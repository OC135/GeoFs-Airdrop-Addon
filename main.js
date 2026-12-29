// ==UserScript==
// @name         GeoFS Airdrop
// @namespace    https://github.com/OC135/geofs-airdrop
// @version      1.5.0
// @description  ほかのプレイヤーの機体に搭乗し、投下ボタンで自機をパレットごと空中投下する。パラシュートで降下し、着地するとパラシュートが前後に倒れて消える。このアドオンを入れている人どうしは、相手のパラシュートも見える
// @match        https://geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=geo-fs.com
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    /* ================================================================== *
     *  ★ 設定
     * ================================================================== */
    const PALLET = {
        url: "https://raw.githubusercontent.com/OC135/test8/refs/heads/main/hmvpallet1.glb",
        // .glb の中のノード名(Blenderのオブジェクト名)
        frontChute: ["立方体.001", "立方体.003"],   // 前に倒れるパラシュート(ひもと傘)
        rearChute: ["立方体.002", "球.002"],        // 後ろに倒れるパラシュート(ひもと傘)
        sling: ["立方体"],                          // パレットとパラシュートをつなぐ吊りひも。パラシュートと一緒に消える
        // 寸法(m)。モデルの原点から、前・上・右をプラスとする
        apex: [-0.1, 3.38],       // 吊りひもの頂点 [前後, 高さ]。パラシュートはここを支点にして倒れる
        bottom: -0.942,           // パレットの底の高さ
        // このモデルが想定している車両(高機動車)の startAltitude。違う高さの機体で乗ったときは、その差だけパレットを上下にずらす
        baseStartAltitude: 0.9,
    };

    const CARGO_HEIGHT = -0.6;    // 投下を始める位置の高さ(m)。搭乗した機体の原点から見て、上がプラス
    const EXIT_ACCEL = 6;         // 機体の後ろへ滑り出る加速度(m/s²)
    const DESCENT_SPEED = 7;      // パラシュートで降りる速さ(m/s)。小さくするとゆっくりになる
    const DRIFT_SEC = 2.5;        // 前向きの速度が弱まる速さ(秒)。大きくすると、投下した方向へ遠くまで流れる
    const SKID_DECEL = 15;        // 低空で投下して、速度が残ったまま接地したときの減速(m/s²)。小さくすると長く滑る
    const LEVEL_SEC = 1.5;        // 投下したときの上下角度が水平に戻る速さ(秒)
    const INFLATE_SEC = 1.5;      // 機体から出たあと、パラシュートが開くまでの時間(秒)
    const FALL_SEC = 1.6;         // 着地してから、パラシュートが地面に倒れるまでの時間(秒)
    const VANISH_SEC = 1;         // 倒れてから消えるまでの時間(秒)
    const PALLET_SEC = 3;         // 着地してから、パレットが消えるまでの時間(秒)。パラシュートより先には消えない

    const HIDDEN_ID = 9990000;    // 搭乗中に送る機体ID。どの機体でもない番号なので、ほかの人の画面に自機のモデルが出ない
    const BOARD_TIMEOUT_MS = 20000;   // 遠くの相手のデータが、この時間届かなければ搭乗をあきらめる
    const LOST_MS = 10000;        // 搭乗中に相手のデータがこの時間途切れたら、見失ったとみなす
    const MAX_RESULTS = 20;

    // GeoFSには、自機から10m以内に近づいたプレイヤーを非表示にする仕様がある。それを無効にする期間
    //   true  : いつでも(普通に走っているときや飛んでいるときも、近づいたプレイヤーが消えない)
    //   false : 搭乗を始めてから着地するまで
    const ALWAYS_SHOW_OVERLAPPING = true;

    // ほかの人のパラシュートとパレットを表示する距離(m)。GeoFSがほかの機体を表示する距離と同じ
    const REMOTE_RANGE = 10000;
    const REMOTE_MAX = 10;        // 同時に表示する数の上限

    /* ------------------------------------------------------------------ */

    const warn = (...a) => console.warn("[Airdrop]", ...a);
    const RAD = Math.PI / 180;
    const clamp01 = (x) => Math.min(1, Math.max(0, x));
    const own = () => geofs.aircraft.instance;
    // lla から [東, 北, 上] メートルだけ動かした位置
    const offset = (lla, meters) => V3.add([lla[0], lla[1], lla[2]], xyz2lla(meters, lla));
    // 機首の向き。htr は [方位, 上下(機首上げがマイナス), 傾き(右上がりがプラス)] の度
    const forwardOf = (htr) => {
        const h = htr[0] * RAD, p = -htr[1] * RAD;
        return [Math.sin(h) * Math.cos(p), Math.cos(h) * Math.cos(p), Math.sin(p)];
    };

    /* ------------------------------------------------------------------ *
     *  状態
     *    idle       : 何もしていない
     *    boarding   : 搭乗する相手の近くへ移動し、相手のデータを待っている
     *    riding     : 搭乗中
     *    exiting    : 投下され、機体の後ろへ滑り出ている
     *    descending : パラシュートで降下中
     *    landed     : 接地した。止まってから PALLET_SEC 秒たつと、自機を物理演算に返して idle に戻る
     * ------------------------------------------------------------------ */
    let phase = "idle";
    let ride = null;      // { id, name, home, since, pose, velocity, ... }
    let pallet = null;    // 今あるパレット(着地して PALLET_SEC 秒たつと消えて null に戻る)
    let onChange = () => {};
    const carried = () => phase !== "idle";
    const aboard = () => phase === "boarding" || phase === "riding";

    function setPhase(next, message) {
        phase = next;
        if (pallet && !aboard()) sendSoon();
        onChange(message || "");
    }

    // 投下や着地がほかの人に早く伝わるように、次の送信を待たずに送る
    function sendSoon() {
        if (multiplayer.nextUpdateTime) multiplayer.nextUpdateTime = Date.now() - 1;
    }

    /* ------------------------------------------------------------------ *
     *  パレット
     * ------------------------------------------------------------------ */
    class Pallet {
        constructor() {
            this.landed = false;      // 接地して止まった
            this.time = 0;            // 止まってからの秒数
            this.chutesGone = false;
            this.visible = false;
            this.lla = null;
            this.model = new geofs.api.Model(PALLET.url, { justLoad: true, shadows: window.SHADOWS_CAST, incrementallyLoadTextures: false });
            // 投下した瞬間に出せるように、隠したまま先に描画の準備をしておく
            Promise.resolve(this.model.loadedPromise).then(() => {
                if (this.model.destroyed) return;
                this.model.setVisibility(this.visible);
                this.model.addToWorld();
            });
        }

        // 載っている車両の位置と姿勢に合わせて置く。lift は車両の高さの違いによる上下のずれ
        place(lla, htr, lift) {
            this.lift = lift;
            this.lla = offset(lla, [0, 0, lift]);
            this.htr = htr.slice(0, 3);
            this.sync();
        }

        sync() {
            if (this.model._model && this.lla) this.model.setPositionOrientationAndScale(this.lla, this.htr, null);
        }

        show() {
            this.visible = true;
            if (this.model._model) this.model.setVisibility(true);
        }

        // ノードを、パレットの座標(前X・上Y・右Z)で動かす
        transform(names, matrix) {
            if (!this.model.isReady()) return;
            for (const name of names) {
                const node = this.model.getNode(name);
                if (node) node.matrix = Cesium.Matrix4.multiply(matrix, node.originalMatrix, new Cesium.Matrix4());
                else if (!Pallet.warned.has(name)) { Pallet.warned.add(name); warn("パレットのモデルにノードがありません:", name); }
            }
        }

        // open: 開き具合(0〜1)
        inflate(open) {
            const [x, y] = PALLET.apex;
            const wide = 0.04 + 0.96 * open, long = 0.08 + 0.92 * Math.min(1, open * 1.6);
            const m = about([x, y, 0], Cesium.Matrix4.fromScale(new Cesium.Cartesian3(wide, long, wide)));
            this.transform([...PALLET.frontChute, ...PALLET.rearChute], m);
        }

        // t: 倒れ具合(0〜1)。支点を中心に前後へ倒れ、地面に着くころに傘がしぼむ
        collapse(t) {
            const [x, y] = PALLET.apex;
            const angle = 71 * RAD * t * t;               // だんだん速く倒れる
            const flat = 1 - 0.9 * clamp01((t - 0.55) / 0.45);
            const squash = about([0, PALLET.bottom, 0], Cesium.Matrix4.fromScale(new Cesium.Cartesian3(1, flat, 1)));
            const fall = (direction) => {
                const turn = Cesium.Matrix4.fromRotationTranslation(Cesium.Matrix3.fromRotationZ(-direction * angle));
                return Cesium.Matrix4.multiply(squash, about([x, y, 0], turn), new Cesium.Matrix4());
            };
            this.transform(PALLET.frontChute, fall(1));
            this.transform(PALLET.rearChute, fall(-1));
            this.transform(PALLET.sling, squash);
        }

        // 着地後に毎フレーム呼ぶ。消す時間になったら true を返す
        update(dt) {
            this.time += dt;
            this.sync();
            const chuteEnd = FALL_SEC + VANISH_SEC;
            if (!this.chutesGone) {
                this.collapse(clamp01(this.time / FALL_SEC));
                if (this.time >= chuteEnd) {
                    this.chutesGone = true;
                    [...PALLET.frontChute, ...PALLET.rearChute, ...PALLET.sling].forEach((n) => this.model.setNodeVisibilityByName(n, false));
                }
            }
            return this.time >= Math.max(PALLET_SEC, chuteEnd);
        }

        destroy() { this.model.destroy(); }
    }
    Pallet.warned = new Set();

    // point を中心にして matrix を効かせる
    function about(point, matrix) {
        const p = new Cesium.Cartesian3(...point), back = new Cesium.Cartesian3(-point[0], -point[1], -point[2]);
        const moved = Cesium.Matrix4.multiply(Cesium.Matrix4.fromTranslation(p), matrix, new Cesium.Matrix4());
        return Cesium.Matrix4.multiplyByTranslation(moved, back, new Cesium.Matrix4());
    }

    function removePallet() {
        if (pallet) pallet.destroy();
        pallet = null;
    }

    // 機体から出て seconds 秒後の、パラシュートの開き具合
    function openness(seconds) {
        const left = 1 - clamp01(seconds / INFLATE_SEC);
        return 1 - left * left;
    }

    const ownLift = () => PALLET.baseStartAltitude - (own().definition.startAltitude || PALLET.baseStartAltitude);

    /* ------------------------------------------------------------------ *
     *  自機(搭乗中は隠し、投下するとパレットの上に現れる)
     * ------------------------------------------------------------------ */
    // 物理演算を使わず、自機を指定した位置・姿勢・速度にする
    function poseOwn(lla, htr, velocity) {
        const inst = own(), body = inst.rigidBody, zero = () => [0, 0, 0];
        // 車両のアニメーションは速度から車輪を回すので、部品を並べる間は止まっていることにする
        body.v_linearVelocity = zero();
        body.v_angularVelocity = zero();
        inst.groundContact = false;
        inst.place(lla.slice(0, 3), htr.slice(0, 3));
        inst.object3d.compute(inst.llaLocation);
        inst.render();
        // GeoFS 4 は毎回ここで慣性を計算し直すが、3.9 の同じ名前の関数は、向きによって値をマイナスにしてしまい、
        // 地面に触れるたびに回転が加速する。3.9 では本体も使っていないので呼ばない
        if (geofs.version >= 4) body.updateInertiaTensor();
        body.clearForces();
        body.v_linearVelocity = velocity.slice();
        body.v_prevLinearVelocity = velocity.slice();
        body.v_prevAngularVelocity = zero();
        body.v_angularAcceleration = zero();
        body.v_acceleration = [0, 0, 9.81];
        body.v_prevAcceleration = [0, 0, 9.81];
        inst.htrAngularSpeed = zero();
        // 計器と、マルチプレイヤーで送る速度
        inst.velocity = velocity.slice();
        inst.airVelocity = velocity.slice();
        inst.velocityScalar = inst.trueAirSpeed = V3.length(velocity);
        inst.groundSpeed = Math.hypot(velocity[0], velocity[1]);
        inst.stalling = false;
    }

    // カメラの切り替えなどで再表示されるので、搭乗中は毎フレーム確かめる
    function hideOwn() {
        const object = own().object3d;
        if (object && object.visible !== false) own().setVisibility(false);
    }

    // 追尾カメラの距離。車両のカメラは近すぎて機体の中に入るため、搭乗中と降下中だけ離す
    const zoom = {
        saved: null,
        // 距離を持つ項目の名前は、GeoFS 4 が distanceCurrent、3.9 が distance
        keyOf: (mode) => (mode.distanceCurrent !== undefined ? "distanceCurrent" : "distance"),
        modes() { return ["follow", ...(geofs.camera.stationModes || [])].map((n) => geofs.camera.definitions[n]).filter((d) => d && d[this.keyOf(d)]); },
        set(distance) {
            if (!this.saved) this.saved = this.modes().map((mode) => ({ mode, key: this.keyOf(mode), distance: mode[this.keyOf(mode)] }));
            this.saved.forEach((s) => { s.mode[s.key] = Math.max(distance, s.distance); });
        },
        restore() {
            (this.saved || []).forEach((s) => { s.mode[s.key] = s.distance; });
            this.saved = null;
        },
    };

    /* ------------------------------------------------------------------ *
     *  ほかのプレイヤー
     * ------------------------------------------------------------------ */
    // 受信が続いていた時間の合計。ポーズ中や通信の途切れは数えない(その間に見失ったことにしない)
    const received = { total: 1, at: 0 };
    const isLive = (u) => !!u.__airdropLive && received.total - u.__airdropLive < LOST_MS;
    const userName = (u) => u.callsign || (u.lastUpdate && u.lastUpdate.cs) || "(名前なし)";
    const aircraftName = (u) => (u.aircraftName && u.aircraftName !== "unknown" ? u.aircraftName : "不明な機体");
    const lastKnown = (u) => u.__airdropCo || (u.lastUpdate && u.lastUpdate.co);

    /*  GeoFSは、相手の向きも「その瞬間の回転の速さ」から先読みして描く。地上を走る車両は段差で細かく揺れるので、
     *  先読みした向きは何十度もずれることがある。実際に届いた向きから大きく離れたら、届いた向きを使う
     */
    function steady(drawn, sent) {
        if (!sent) return drawn;
        const pose = drawn.slice(0, 6);
        for (const i of [3, 4, 5]) if (!(Math.abs(fixAngle(pose[i] - sent[i])) < 8)) pose[i] = sent[i];
        return pose;
    }

    // 相手の今の位置と姿勢 [緯度, 経度, 高度, 方位, 上下, 傾き]
    function poseOf(user) {
        const last = user.lastUpdate;
        if (user.model && user.currentInterpolatedCoord) return steady(user.currentInterpolatedCoord, last && last.co);   // 画面に描かれている位置
        if (!isLive(user) || !last || !last.ve) return lastKnown(user);
        const elapsed = Math.min(3000, Math.max(0, multiplayer.getServerTime() - last.ti));
        return last.co.map((v, i) => (i < 3 ? v + (last.ve[i] || 0) * elapsed : v));
    }

    // 相手の速度 [東, 北, 上] m/s
    function velocityOf(user) {
        const last = user.lastUpdate;
        if (!isLive(user) || !last || !last.ve) return [0, 0, 0];
        return lla2xyz(V3.scale(last.ve.slice(0, 3), 1000), last.co);
    }

    const normalize = (text) => String(text).normalize("NFKC").toLowerCase();
    function searchPlayers(query) {
        const words = normalize(query).split(/\s+/).filter(Boolean), here = own().llaLocation;
        return Object.values(multiplayer.users)
            .filter((u) => !u.isTraffic && lastKnown(u))
            .filter((u) => { const text = normalize(userName(u) + " " + aircraftName(u)); return words.every((w) => text.includes(w)); })
            .map((user) => ({ user, km: geofs.utils.llaDistanceInMeters(lastKnown(user), here, here) / 1000 }))
            .sort((a, b) => a.km - b.km);
    }

    /* ------------------------------------------------------------------ *
     *  ① 搭乗
     * ------------------------------------------------------------------ */
    function board(user) {
        const sharing = multiplayer.flightSharing && multiplayer.flightSharing.status;
        if (sharing) return onChange("操縦の共有中は搭乗できません。");
        if (flight.recorder && flight.recorder.playing) return onChange("リプレイの再生中は搭乗できません。");
        if (carried() && !aboard()) return onChange("降下が終わってから搭乗してください。");
        const inst = own();
        // 乗り換えるときは、最初に搭乗した場所を覚えたままにする
        const home = carried() ? ride.home : homeCoordinates(inst);
        guard = null;
        removePallet();
        pallet = new Pallet();
        ride = { id: String(user.id), name: userName(user), aircraft: aircraftName(user), home, since: Date.now(), radius: 0 };
        ride.pose = lastKnown(user).slice();
        ride.velocity = [0, 0, 0];

        if (geofs.autopilot && geofs.autopilot.on && geofs.autopilot.turnOff) geofs.autopilot.turnOff();
        if (inst.crashed) { inst.crashed = inst.crashNotified = false; if (ui.hideCrashNotification) ui.hideCrashNotification(); }
        controls.throttle = 0;
        setPhase("boarding");
        poseOwn(ride.pose, ride.pose.slice(3, 6), ride.velocity);
        if (!["follow", ...(geofs.camera.stationModes || [])].includes(geofs.camera.currentModeName)) {
            geofs.camera.set(geofs.camera.modes.findIndex((m) => m && m.name === "follow"));
        }
        zoom.set(45);
        hideOwn();
    }

    // 元の場所へ戻るための座標(geofs.flyTo に渡す形)
    function homeCoordinates(inst) {
        const ground = inst.groundContact || inst.crashed;
        const [lat, lon, alt] = inst.llaLocation;
        return [lat, lon, ground ? 0 : alt, inst.htr[0], !ground, (inst.trueAirSpeed || 0) * 1.9438];
    }

    // 搭乗・降下をやめる。自機はその場に残る
    function release(message) {
        const wasCarried = carried();
        removePallet();
        zoom.restore();
        ride = null;
        setPhase("idle", message);
        if (wasCarried) own().setVisibility(true);
    }

    function goHome(message) {
        const home = ride && ride.home;
        release(message);
        if (home) geofs.flyTo(home);
    }

    /* ------------------------------------------------------------------ *
     *  ② 投下
     * ------------------------------------------------------------------ */
    function drop() {
        if (phase !== "riding") return;
        ride.exitTime = 0;
        ride.exitHtr = [ride.pose[3], ride.pose[4], 0];   // 投下した瞬間の機首の上下角度で出る
        // 地上を走っている相手から降りるときは、相手の揺れを引き継がず、地面の傾きに合わせて出る
        const ground = terrainAt(ride.pose);
        if (ground !== null && ride.pose[2] - ground < 6 && V3.length(ride.velocity) < 45) ride.exitHtr = slopeHtr(ride.pose, ride.pose[3]);
        ride.htr = ride.exitHtr.slice();
        ride.position = ride.pose.slice(0, 3);
        ride.velocity[2] = 0;                             // 上昇・下降の速度は入れない
        ride.exitLength = Math.min(35, Math.max(8, ride.radius || 15));
        controls.throttle = 0;
        pallet.inflate(0);
        setPhase("exiting");
        stepExit(0);
        own().setVisibility(true);
        pallet.show();
    }

    // 機体と同じ速度で進みながら、機首の角度に沿って後ろへ滑り出る
    function stepExit(dt) {
        ride.exitTime += dt;
        ride.pose = offset(ride.pose, V3.scale(ride.velocity, dt));
        const forward = forwardOf(ride.exitHtr);
        const slid = EXIT_ACCEL * ride.exitTime * ride.exitTime / 2, slidSpeed = EXIT_ACCEL * ride.exitTime;
        ride.position = offset(ride.pose, V3.add(V3.scale(forward, -slid), [0, 0, CARGO_HEIGHT]));
        // 地面すれすれや地上では、地面の上を滑って機体の外へ出る(出きるまでは着地させない)
        const rest = restHeight(ride.position), grounded = ride.position[2] <= rest;
        if (grounded) {
            ride.position[2] = rest;
            settleOnSlope(dt);
        }
        const flat = V3.add(ride.velocity, V3.scale([forward[0], forward[1], 0], -slidSpeed));
        placeDrop(flat);
        pallet.inflate(0);
        if (slid < ride.exitLength) return;

        // ここから降下。機体と同じ方向への速度を引き継ぐ。空中では後ろ向きにはしない
        const speed = Math.hypot(ride.velocity[0], ride.velocity[1]);
        const kept = speed > 1 ? Math.max(0, speed - slidSpeed) / speed : 0;
        ride.velocity = grounded ? flat : [ride.velocity[0] * kept, ride.velocity[1] * kept, 0];
        ride.dropTime = 0;
        setPhase("descending");
    }

    function stepDescent(dt) {
        ride.dropTime += dt;
        const slow = Math.exp(-dt / DRIFT_SEC);
        const v = ride.velocity;
        ride.velocity = [v[0] * slow, v[1] * slow, v[2] + (-DESCENT_SPEED - v[2]) * (1 - Math.exp(-dt))];
        ride.htr[1] *= Math.exp(-dt / LEVEL_SEC);
        const height = ride.position[2];
        ride.position = offset(ride.position, V3.scale(ride.velocity, dt));
        pallet.inflate(openness(ride.dropTime));
        const rest = restHeight(ride.position);
        if (rest === -Infinity) ride.position[2] = height;   // 地面の高さが分かるまでは、降りずに待つ
        if (ride.position[2] > rest) return placeDrop(ride.velocity);
        readyToDrive(own());
        setPhase("landed");
        stepLanded(0);
    }

    // 自機とパレットを一緒に動かす
    function placeDrop(velocity) {
        pallet.place(ride.position, ride.htr, ownLift());
        poseOwn(ride.position, ride.htr, velocity);
    }

    // パレットの底が地面に着くときの、自機の高さ
    const restHeight = (lla) => groundAt(lla) - PALLET.bottom - ownLift();

    /*  地面(空母などの物体を含む)の高さ。地形がまだ読み込まれていなければ null。
     *  geofs.getGroundAltitude は、遠くへ移動した直後に移動前の高さを返すことがあるので使わない
     */
    function terrainAt(lla) {
        const object = geofs.objects && geofs.objects.getAltitudeAtLocation && geofs.objects.getAltitudeAtLocation(lla);
        if (object && object.location) return object.location[2];
        const scene = geofs.api.viewer.scene;
        // 地形データの継ぎ目(縦・横・斜め)の真上では高さを取れないことがあるので、そのときは約1mずらして調べ直す
        for (const [north, east] of [[0, 0], [1e-5, 0], [0, 1e-5], [-1e-5, -2e-5]]) {
            const point = Cesium.Cartographic.fromDegrees(lla[1] + east, lla[0] + north, Math.max(lla[2], 1));
                const tiles = geofs.api.gts || geofs.api.googleTileset;   // Googleの3Dタイルを使っているとき(4 / 3.9)
            const height = tiles ? tiles.getHeight(point, scene) : scene.globe.getHeight(point);
            if (typeof height === "number" && height > -1000) return height;
        }
        return null;
    }
    /*  投下した自機の下の地面の高さ。画面の地形から取れないときは、
     *    1. 直前(1秒以内)に取れた高さ … 継ぎ目に乗っただけのとき
     *    2. 問い合わせておいた高さ     … 地形がまだ読み込まれていないとき
     *  の順に使う。どちらもなければ -Infinity。飛行場では地形が平らにならされていて、2 とは数m違うことがある
     */
    function groundAt(lla) {
        const height = terrainAt(lla), now = Date.now();
        if (height !== null) {
            ride.seen = height;
            ride.seenAt = now;
            return height;
        }
        if (now - (ride.seenAt || 0) < 1000) return ride.seen;
        return typeof ride.ground === "number" ? ride.ground : -Infinity;
    }

    /*  地面の正確な高さを、約1秒ごとに問い合わせておく(画面の地形の読み込みとは別に届く)。
     *  地面の高さが分からないまま降りると地下に潜り、地下からは地形が読み込まれないので、抜け出せなくなる
     */
    function askGround() {
        const asked = ride, now = Date.now();
        if (asked.asking || now - (asked.askedAt || 0) < 1000 || !geofs.api.getGuarantiedGroundAltitude) return;
        asked.asking = true;
        asked.askedAt = now;
        geofs.api.getGuarantiedGroundAltitude([ride.position[0], ride.position[1], 0]).then((result) => {
            const height = result && result[0] && result[0].height;
            if (typeof height === "number") asked.ground = height;
        }).catch(() => {}).then(() => { asked.asking = false; });
    }

    /* ------------------------------------------------------------------ *
     *  着地
     * ------------------------------------------------------------------ */
    // 地面の傾きに合わせた姿勢。高さを取れない点があれば、反対側の点と中央との差で代用する
    function slopeHtr(position, heading) {
        const h = heading * RAD, centre = terrainAt(position);
        const rise = (ahead, right) => {
            const height = terrainAt(offset(position, [ahead * Math.sin(h) + right * Math.cos(h), ahead * Math.cos(h) - right * Math.sin(h), 0]));
            return height === null || centre === null ? null : height - centre;
        };
        const slope = (plus, minus, distance) => {
            if (plus === null && minus === null) return 0;
            const mean = plus === null ? -minus : minus === null ? plus : (plus - minus) / 2;
            const angle = Math.atan2(mean, distance) / RAD;
            return Math.abs(angle) < 60 ? angle : 0;
        };
        return [heading, -slope(rise(2, 0), rise(-2, 0), 2), slope(rise(0, 1), rise(0, -1), 1)];
    }

    // 地面の傾きになじませる
    function settleOnSlope(dt) {
        const slope = slopeHtr(ride.position, ride.htr[0]), rate = 1 - Math.exp(-dt / 0.15);
        ride.htr = ride.htr.map((v, i) => v + (slope[i] - v) * rate);
    }

    /*  接地してからパレットが消えるまで。この間は物理演算を使わず、毎フレーム地面の高さに合わせ直す。
     *  着地した直後は地形の細かいデータが読み込まれて地面の高さが変わることがあり、物理演算に任せると
     *  車両が地面にめり込んで弾き飛ばされてしまうため
     */
    function stepLanded(dt) {
        const [east, north] = ride.velocity, speed = Math.hypot(east, north);
        const slower = Math.max(0, speed - SKID_DECEL * dt), ratio = speed > 0 ? slower / speed : 0;
        ride.velocity = [east * ratio, north * ratio, 0];
        ride.position = offset(ride.position, V3.scale(ride.velocity, dt));
        const rest = restHeight(ride.position);
        if (rest !== -Infinity) {
            ride.position[2] = rest;
            settleOnSlope(dt);
        }
        placeDrop(ride.velocity);
        if (!pallet.landed) {
            ride.dropTime += dt;
            pallet.inflate(openness(ride.dropTime));
            if (slower > 1 || ride.dropTime < INFLATE_SEC) return;   // 止まって、パラシュートが開ききってから倒す
            ride.velocity = [0, 0, 0];
            pallet.landed = true;
            sendSoon();
            return;
        }
        const finished = pallet.update(dt);
        if (pallet.chutesGone) zoom.restore();
        // 物理演算には読み込まれた地形が必要なので、少しの間は待つ
        if (finished && rest !== -Infinity && (terrainAt(ride.position) !== null || pallet.time > 10)) handOver();
    }

    // パレットを片付けて、自機をGeoFSの物理演算に返す
    function handOver() {
        const inst = own(), ground = groundAt(ride.position);
        const spot = [ride.position[0], ride.position[1], ground + (inst.definition.startAltitude || PALLET.baseStartAltitude)];
        poseOwn(spot, slopeHtr(spot, ride.htr[0]), [0, 0, 0]);
        restartPhysics(ground);
        // 翼のある機体は、離陸を妨げないように短くする
        const watch = inst.airfoils && inst.airfoils.length ? 4000 : GUARD_MS;
        guard = { until: Date.now() + watch, lla: spot, heading: ride.htr[0], height: 0, holdUntil: 0, times: 0 };
        removePallet();
        ride = null;
        setPhase("idle", "走り出せます。");
    }

    /*  走り出してからしばらくの間、車両が弾き飛ばされていないか見張る。
     *  走行中に地形の細かいデータが読み込まれて地面が動くと、めり込んだ車両が激しく回転することがあるので、
     *  その場合は直前の位置で地面に置き直す
     */
    const GUARD_MS = 30000;
    let guard = null;   // { until, lla, heading, height: 最後に正常だった位置・方位・地面からのずれ, holdUntil: この時刻まで地面に固定, times: 置き直した回数 }

    function watchCar() {
        if (Date.now() > guard.until) { guard = null; return; }
        const inst = own(), body = inst.rigidBody, lla = inst.llaLocation, startAltitude = inst.definition.startAltitude || PALLET.baseStartAltitude;
        const ground = terrainAt(V3.isValid(lla) ? lla : guard.lla);
        const numbers = [...lla, ...inst.htr, ...body.v_linearVelocity, ...body.v_angularVelocity];
        const height = ground === null ? guard.height : lla[2] - ground - startAltitude;   // 正しい高さからのずれ
        const wild = !numbers.every((v) => isFinite(v))
            || Math.hypot(body.v_angularVelocity[0], body.v_angularVelocity[1]) > 2    // 縦や横の激しい回転
            || Math.abs(body.v_angularVelocity[2]) > 2.5                               // 水平の激しい回転(普通のハンドル操作は1くらいまで)
            || body.v_linearVelocity[2] > 8                                            // 打ち上げ
            || inst.object3d.getWorldFrame()[2][2] < 0.3                               // 横転
            || height < -1.5 || (height > 1.5 && height - guard.height > 1);           // 地面の下・一瞬で浮いた
        if (!wild && !inst.crashed) {
            guard.lla = lla.slice(0, 3);
            guard.heading = inst.htr[0];
            guard.height = height;
            return;
        }
        // 地面に置き直して、少しの間固定する。繰り返すときは固定する時間を延ばす(最長2秒)
        guard.times++;
        guard.holdUntil = Date.now() + Math.min(2000, 300 * guard.times);
        guard.height = 0;
        if (inst.crashed) {
            inst.crashed = inst.crashNotified = false;
            if (ui.hideCrashNotification) ui.hideCrashNotification();
            if (!inst.engine.on) readyToDrive(inst);
        }
        holdCar();
    }

    // 地面に固定している間の処理。固定が終わったら物理演算を始め直す
    function holdCar() {
        const base = terrainAt(guard.lla);
        if (base === null) return;
        const spot = [guard.lla[0], guard.lla[1], base + (own().definition.startAltitude || PALLET.baseStartAltitude)];
        poseOwn(spot, slopeHtr(spot, guard.heading), [0, 0, 0]);
        if (Date.now() < guard.holdUntil) return;
        guard.holdUntil = 0;
        restartPhysics(base);
    }

    // 地面に置いた自機の物理演算を、止まった状態から始める
    function restartPhysics(ground) {
        const inst = own();
        inst.rigidBody.reset();
        inst.rigidBody.clearImpulseQueue();
        flight.reset(ground);
        flight.elevationAtPreviousLocation = ground;
        geofs.groundElevation = ground;
        (inst.collisionPoints || []).forEach((p) => { p.lastGroundAltitude = ground; p.wrongAltitudeTries = 0; });
        // このあと地面の高さが変わっても、GeoFS本体が車両の高さを合わせ直すようにする(場所を移動した直後と同じ状態)
        inst.groundContact = true;
        inst.absoluteStartAltitude = false;
        if (geofs.probeTerrain) geofs.probeTerrain();
    }

    // すぐに走り出せる状態にする(ブレーキを解除し、エンジンが止まっていればかける)
    function readyToDrive(inst) {
        controls.throttle = 0;
        controls.parkingBrake = 0;
        controls.brakes = 0;
        inst.brakesOn = false;
        if (inst.engine.on) return;
        const starter = controls.setters && controls.setters.setEngines;
        if (starter && starter.set) starter.set();              // GeoFS 4
        else if (inst.startEngine) inst.startEngine();          // GeoFS 3.9
        else inst.engine.on = true;
    }

    /* ------------------------------------------------------------------ *
     *  毎フレームの処理
     * ------------------------------------------------------------------ */
    function stepRide() {
        const user = multiplayer.users[ride.id];
        if (phase === "boarding") {
            if (user && isLive(user) && (user.model || Date.now() - ride.since > 4000)) setPhase("riding");
            else if (!user || Date.now() - ride.since > BOARD_TIMEOUT_MS) return goHome(ride.name + " のデータが届かないため、搭乗できませんでした。");
        } else if (!user || !isLive(user)) {
            return goHome(ride.name + " を見失ったため、元の場所へ戻りました。");
        }
        ride.pose = poseOf(user).slice();
        ride.velocity = velocityOf(user);
        const sphere = user.model && user.model.isReady() && user.model._model.boundingSphere;
        if (sphere && sphere.radius !== ride.radius) {
            ride.radius = sphere.radius;
            zoom.set(Math.min(150, Math.max(45, sphere.radius * 2.5)));
        }
        poseOwn(ride.pose, ride.pose.slice(3, 6), ride.velocity);
        hideOwn();
    }

    function step(dt) {
        if (aboard()) return stepRide();
        if (ride && ride.position) askGround();
        if (phase === "exiting") stepExit(dt);
        else if (phase === "descending") stepDescent(dt);
        else if (phase === "landed") stepLanded(dt);
    }

    /* ------------------------------------------------------------------ *
     *  ほかの人のパラシュート
     *  位置と一緒に送るデータ(st)に、投下の状態を adp という名前で載せる。サーバーはそのまま中継する。
     *    [状態, その状態になってからの秒数, lift] … 状態 1=機体から出ている 2=降下中 3=着地した
     *    着地したときは、続けてパレットの 緯度, 経度, 高度, 方位, 上下, 傾き(すぐに走り出しても、パレットの位置がずれないように)
     * ------------------------------------------------------------------ */
    const EXITING = 1, DESCENDING = 2, LANDED = 3;
    const round = (value, digits) => Number(value.toFixed(digits));

    function dropSignal() {
        if (!pallet || aboard()) return null;
        if (phase === "exiting") return [EXITING, round(ride.exitTime, 2), round(pallet.lift, 2)];
        if (!pallet.landed) return [DESCENDING, round(ride.dropTime, 2), round(pallet.lift, 2)];
        const [lat, lon, alt] = pallet.lla;
        return [LANDED, round(pallet.time, 2), round(pallet.lift, 2), round(lat, 7), round(lon, 7), round(alt, 2), ...pallet.htr.map((v) => round(v, 2))];
    }

    // ほかの人から届くデータなので、形が正しいものだけを使う
    function readSignal(st) {
        const a = st && st.adp;
        if (!Array.isArray(a) || !a.every((v) => typeof v === "number" && isFinite(v))) return null;
        const [state, time, lift] = a;
        if (![EXITING, DESCENDING, LANDED].includes(state) || a.length < (state === LANDED ? 9 : 3) || Math.abs(lift) > 20) return null;
        return { state, time: Math.max(0, time), lift, lla: a.slice(3, 6), htr: a.slice(6, 9) };
    }

    const remotes = new Map();   // プレイヤーのID -> { pallet, state, time, lift, co, ve, ti, ... }

    function removeRemote(id) {
        const remote = remotes.get(id);
        if (remote) remote.pallet.destroy();
        remotes.delete(id);
    }

    const distanceTo = (lla) => { const here = own().llaLocation; return geofs.utils.llaDistanceInMeters(lla, here, here); };

    // プレイヤーのデータが届くたびに呼ばれる
    function receiveDrop(user, update) {
        const id = String(user.id), signal = readSignal(update.st);
        let remote = remotes.get(id);
        if (!signal) {
            user.__airdropDone = false;
            if (!remote || remote.state === LANDED) return;
            // 着地の知らせを受け取りそこねたときは、その場で着地させる。空中なら、降下をやめたとみなして消す
            const ground = remote.lla && terrainAt(remote.lla);
            if (typeof ground !== "number" || remote.lla[2] - ground > 20) return removeRemote(id);
            return landRemote(remote, [remote.lla[0], remote.lla[1], ground - PALLET.bottom - remote.lift], [remote.htr[0], 0, 0], 0);
        }
        if (signal.state !== LANDED) {
            user.__airdropDone = false;
            if (remote && remote.state === LANDED) { removeRemote(id); remote = null; }   // 続けて次の降下が始まった
        }
        if (user.__airdropDone || distanceTo(update.co) > REMOTE_RANGE) return;
        if (!remote) {
            if (remotes.size >= REMOTE_MAX) return;
            remote = { pallet: new Pallet(), state: 0, lla: null, error: [0, 0, 0], source: "" };
            remotes.set(id, remote);
        }
        if (remote.state === LANDED) return;
        const delay = Math.min(3, Math.max(0, (multiplayer.getServerTime() - update.ti) / 1000));
        if (signal.state === LANDED) {
            const watched = !!remote.lla;   // 降下から見ていたときは、知らせが少し遅れても、倒れる動きを最初から見せる
            remote.lift = signal.lift;
            return landRemote(remote, offset(signal.lla, [0, 0, -signal.lift]), signal.htr, watched ? 0 : signal.time + delay);
        }
        Object.assign(remote, { state: signal.state, time: signal.time + delay, lift: signal.lift, co: update.co, ve: update.ve || [0, 0, 0], ti: update.ti });
    }

    function landRemote(remote, lla, htr, time) {
        remote.state = LANDED;
        remote.pallet.place(lla, htr, remote.lift);
        remote.pallet.inflate(1);
        remote.pallet.landed = true;
        remote.pallet.time = time;
        remote.pallet.show();
    }

    function stepRemotes(dt) {
        for (const [id, remote] of remotes) {
            const user = multiplayer.users[id];
            if (!user || !isLive(user) || distanceTo(remote.pallet.lla || remote.co) > REMOTE_RANGE) { removeRemote(id); continue; }
            if (remote.state === LANDED) {
                if (remote.pallet.update(dt)) { user.__airdropDone = true; removeRemote(id); }
                continue;
            }
            remote.time += dt;
            moveRemote(remote, user, dt);
            remote.pallet.inflate(remote.state === EXITING ? 0 : openness(remote.time));
            remote.pallet.show();
        }
    }

    // データは約1秒ごとにしか届かないので、その間は速度から位置を補う
    function moveRemote(remote, user, dt) {
        // 車両が画面に出ていれば、それにぴったり合わせる
        const drawn = user.model && user.currentInterpolatedCoord;
        const elapsed = Math.min(3000, Math.max(0, multiplayer.getServerTime() - remote.ti));
        const target = drawn ? drawn.slice(0, 3) : remote.co.slice(0, 3).map((v, i) => v + remote.ve[i] * elapsed);
        const source = drawn ? "model" : "data" + remote.ti;
        if (remote.lla && source !== remote.source) {
            // 位置の出どころが変わったときのずれは、少しずつ消して、飛んで見えないようにする
            const expected = remote.lla.map((v, i) => v + remote.ve[i] * dt * 1000);
            const error = V3.sub(expected, target);
            remote.error = V3.length(lla2xyz(error, target)) < 40 ? error : [0, 0, 0];
        }
        remote.source = source;
        remote.error = V3.scale(remote.error, Math.exp(-dt / 0.4));
        remote.lla = V3.add(target, remote.error);
        // 着地の知らせが届くまでの間に、地面に潜らないようにする。
        // 大きく潜っているときは、遠くの地形がまだ粗いだけなので、届いた高さのままにする
        const ground = terrainAt(remote.lla);
        const sunk = ground === null ? 0 : ground - PALLET.bottom - remote.lift - remote.lla[2];
        if (sunk > 0 && sunk < 25) remote.lla[2] += sunk;
        remote.htr = (drawn || remote.co).slice(3, 6);
        remote.pallet.place(remote.lla, remote.htr, remote.lift);
    }

    /* ------------------------------------------------------------------ *
     *  GeoFS本体へのフック
     * ------------------------------------------------------------------ */
    function installHooks() {
        // 搭乗中と降下中は、自機の物理演算を止める(計器の更新だけ行う)
        const origTick = flight.tick;
        flight.tick = function (dt, ms, now) {
            if (!carried()) {
                if (!guard) return origTick.apply(this, arguments);
                if (guard.holdUntil) {
                    try { holdCar(); flight.setAnimationValues(dt, now); } catch (e) { warn("見張りを中止しました:", e); guard = null; }
                    return;
                }
                // 座標が壊れると本体の処理が途中で止まるので、その場合も見張りが置き直せるようにする
                try { origTick.apply(this, arguments); } catch (e) { warn("GeoFSの物理演算でエラー:", e); }
                try { watchCar(); } catch (e) { warn("見張りを中止しました:", e); guard = null; }
                return;
            }
            if (weather.atmosphere && weather.atmosphere.update) weather.atmosphere.update(own().llaLocation[2]);
            flight.setAnimationValues(dt, now);
        };

        // 相手の位置が更新された直後に、自機を合わせる(同じフレームのうちに動かさないと、相手の機体が前後に揺れて見える)
        const origUpdate = multiplayer.update;
        multiplayer.update = function (ms) {
            const result = origUpdate.apply(this, arguments);
            try { step(ms / 1000); } catch (e) { warn("エラーのため中止しました:", e); goHome("エラーのため中止しました。"); }
            try { stepRemotes(ms / 1000); } catch (e) { warn("ほかの人のパラシュートを表示できません:", e); [...remotes.keys()].forEach(removeRemote); }
            return result;
        };

        const origUpdateUsers = multiplayer.updateUsers;
        multiplayer.updateUsers = function () {
            const now = Date.now();
            received.total += Math.min(now - received.at, 2000);
            received.at = now;
            return origUpdateUsers.apply(this, arguments);
        };

        // fromMap は約10秒ごとの全世界のデータ、それ以外は約1秒ごとの周辺のデータ
        const origUserUpdate = multiplayer.User.prototype.update;
        multiplayer.User.prototype.update = function (update, fromMap) {
            if (update && update.co) this.__airdropCo = update.co;
            // 相手がポーズすると、同じ時刻のデータが届き続けることがある。新しいデータだけを数える
            const fresh = !fromMap && update && update.ti !== this.__airdropTime;
            if (fresh) { this.__airdropLive = received.total; this.__airdropTime = update.ti; }
            const result = origUserUpdate.apply(this, arguments);
            if (fresh && update.co) try { receiveDrop(this, update); } catch (e) { warn("降下のデータを読めません:", e); }
            return result;
        };

        // 重なったプレイヤーを非表示にする仕様を無効にする(搭乗している機体も、ほかのプレイヤーも対象)。
        // 本体は「距離 > nearVisibilityRange(10m)」のときだけ表示するので、判定の間だけ距離0でも通る値にする
        const origLod = multiplayer.User.prototype.getLOD;
        multiplayer.User.prototype.getLOD = function () {
            if (!ALWAYS_SHOW_OVERLAPPING && !carried()) return origLod.apply(this, arguments);
            const range = multiplayer.nearVisibilityRange;
            multiplayer.nearVisibilityRange = -1;
            try { return origLod.apply(this, arguments); }
            finally { multiplayer.nearVisibilityRange = range; }
        };

        // 搭乗中は、ほかの人の画面で自機が相手の機体に重ならないように、モデルのない機体IDを送る。
        // 投下してからパレットが消えるまでは、送るデータに投下の状態を載せる
        const origSend = multiplayer.sendUpdate;
        multiplayer.sendUpdate = function () {
            const inst = own(), record = inst && inst.aircraftRecord, signal = dropSignal();
            const hide = aboard() && record, id = record && record.id, livery = inst && inst.liveryId, origPost = geofs.ajax.post;
            if (hide) { record.id = HIDDEN_ID; inst.liveryId = null; }
            if (signal) geofs.ajax.post = function (url, data) {
                if (data && data.st) data.st.adp = signal;
                return origPost.apply(this, arguments);
            };
            try { return origSend.apply(this, arguments); }
            finally {
                if (hide) { record.id = id; inst.liveryId = livery; }
                if (signal) geofs.ajax.post = origPost;
            }
        };

        // リセット(Rキー)・場所の移動・機体の変更をしたら、搭乗や降下を終わらせてパレットも片付ける
        const origFlyTo = geofs.flyTo;
        geofs.flyTo = function (to) {
            guard = null;
            if (to && carried()) release("");
            return origFlyTo.apply(this, arguments);
        };
    }

    /* ------------------------------------------------------------------ *
     *  画面
     * ------------------------------------------------------------------ */
    function el(tag, props, ...children) {
        const e = Object.assign(document.createElement(tag), props || {});
        e.append(...children);
        return e;
    }

    // 搭乗中と降下中に画面の下に出る、投下ボタンのバー
    function buildBar() {
        const text = el("div", { style: "font-size:14px;line-height:1.5;text-align:center;white-space:pre-line;" });
        const buttonStyle = "border:0;border-radius:4px;padding:10px 22px;font-size:16px;font-weight:bold;cursor:pointer;color:#fff;";
        const dropButton = el("button", { type: "button", textContent: "投下", style: buttonStyle + "background:#c62828;" });
        const leaveButton = el("button", { type: "button", textContent: "降りて元の場所へ戻る", style: buttonStyle + "background:#546e7a;font-size:13px;font-weight:normal;" });
        const buttons = el("div", { style: "display:flex;gap:10px;justify-content:center;margin-top:8px;" }, dropButton, leaveButton);
        const bar = el("div", {
            className: "airdrop-bar",
            style: "display:none;position:fixed;left:50%;bottom:110px;transform:translateX(-50%);z-index:1000;padding:10px 18px;border-radius:8px;background:rgba(20,24,28,.82);color:#fff;font-family:sans-serif;",
        }, text, buttons);
        dropButton.addEventListener("click", () => { dropButton.blur(); drop(); });
        leaveButton.addEventListener("click", () => { leaveButton.blur(); goHome("元の場所へ戻りました。"); });
        document.body.append(bar);

        let message = "", until = 0;
        const refresh = () => {
            const showMessage = message && Date.now() < until;
            bar.style.display = carried() || showMessage ? "" : "none";
            if (bar.style.display) return;
            buttons.style.display = aboard() ? "flex" : "none";
            dropButton.disabled = phase !== "riding";
            dropButton.style.opacity = dropButton.disabled ? "0.4" : "1";
            if (!carried()) { text.textContent = message; return; }
            const inst = own(), height = Math.max(0, Math.round(inst.llaLocation[2] - (geofs.groundElevation || 0)));
            const state = "対地高度 " + height + "m / 速度 " + Math.round(inst.groundSpeed * 1.9438) + "kt";
            const title = phase === "boarding" ? ride.name + " の機体へ移動しています…"
                : phase === "riding" ? ride.name + " / " + ride.aircraft + " に搭乗中" : phase === "exiting" ? "投下!" : phase === "descending" ? "降下中" : "着地しました";
            text.textContent = title + (phase === "boarding" || phase === "landed" ? "" : "\n" + state);
        };
        setInterval(refresh, 200);
        return (next) => { message = next; until = Date.now() + 6000; refresh(); };
    }

    function buildPanel() {
        const button = el("button", { className: "mdl-button mdl-js-button geofs-f-standard-ui", textContent: "Airdrop", title: "ほかのプレイヤーの機体に搭乗して空中降下する" });
        button.setAttribute("data-toggle-panel", ".airdrop-panel");
        const aircraftButton = document.querySelector('button[data-toggle-panel=".geofs-aircraft-list"]');
        if (aircraftButton) aircraftButton.after(button);
        else document.body.appendChild(button);

        const input = el("input", { type: "search", placeholder: "コールサインか機体名で検索", style: "width:100%;box-sizing:border-box;padding:6px 8px;font-size:14px;" });
        const list = el("div", { style: "max-height:320px;overflow-y:auto;margin:6px 0;" });
        const status = el("div", { style: "font-size:12px;line-height:1.5;margin:6px 0;" });
        const panel = el("div", { className: "geofs-list geofs-toggle-panel airdrop-panel", style: "padding:0 16px 16px;box-sizing:border-box;max-width:380px;" },
            el("h3", { textContent: "空中降下", style: "font-size:20px;line-height:1.4;margin:16px 0 8px;" }),
            el("div", { textContent: "搭乗するプレイヤーを選んでください。投下地点に着いたら、画面の下の「投下」を押します。", style: "font-size:12px;line-height:1.5;margin-bottom:8px;" }),
            input, list, status);
        panel.setAttribute("data-noblur", "true");
        const stop = (e) => e.stopPropagation();   // 入力中のキー操作が機体の操縦に伝わらないようにする
        panel.addEventListener("keydown", stop);
        panel.addEventListener("keyup", stop);
        (document.querySelector(".geofs-ui-left") || document.body).appendChild(panel);

        const rows = new Map();   // 更新中のクリックが外れないよう、行の要素は使い回す
        function rowOf(id) {
            if (!rows.has(id)) {
                const name = el("span", { style: "flex:1;min-width:0;overflow-wrap:anywhere;" }), info = el("span", { style: "white-space:nowrap;font-size:12px;opacity:.75;" });
                const go = el("button", { type: "button", textContent: "搭乗", style: "flex:none;padding:3px 10px;border:1px solid rgba(0,0,0,.3);border-radius:3px;background:transparent;font-size:12px;color:inherit;cursor:pointer;" });
                const element = el("div", { style: "display:flex;align-items:center;gap:8px;padding:5px 4px;border-bottom:1px solid rgba(0,0,0,.12);font-size:13px;" }, name, info, go);
                go.addEventListener("click", () => { go.blur(); const u = multiplayer.users[id]; if (u) board(u); });
                rows.set(id, { element, name, info, go });
            }
            return rows.get(id);
        }

        function render() {
            const found = searchPlayers(input.value), shown = found.slice(0, MAX_RESULTS);
            const elements = shown.map(({ user, km }) => {
                const id = String(user.id), r = rowOf(id), on = aboard() && ride.id === id;
                r.name.textContent = userName(user) + " / " + aircraftName(user);
                r.info.textContent = Math.round(lastKnown(user)[2]) + "m / " + (km < 10 ? km.toFixed(1) : Math.round(km)) + "km先";
                r.go.disabled = on;
                r.go.textContent = on ? "搭乗中" : "搭乗";
                r.element.style.background = on ? "rgba(255,193,7,.45)" : "transparent";
                return r.element;
            });
            if (elements.length !== list.children.length || elements.some((e, i) => list.children[i] !== e)) list.replaceChildren(...elements);
            for (const id of rows.keys()) if (!multiplayer.users[id]) rows.delete(id);
            status.textContent = !found.length ? "見つかりませんでした。" : found.length > shown.length ? found.length + "人中、近い" + shown.length + "人を表示しています(高度 / 距離)。" : found.length + "人(高度 / 距離)";
        }
        input.addEventListener("input", render);
        setInterval(() => { if (list.offsetParent) render(); }, 1000);   // パネルを開いている間だけ更新
        render();
        return render;
    }

    /* ------------------------------------------------------------------ *
     *  起動
     * ------------------------------------------------------------------ */
    const timer = setInterval(() => {
        const g = window.geofs;
        if (!(g && g.aircraft && g.aircraft.instance && g.aircraft.instance.aircraftRecord && g.aircraft.instance.object3d && g.api && g.api.Model &&
              g.camera && g.camera.definitions && window.flight && flight.tick && window.multiplayer && multiplayer.User && multiplayer.update &&
              document.querySelector(".geofs-ui-left"))) return;
        clearInterval(timer);
        installHooks();
        const renderPanel = buildPanel(), notifyBar = buildBar();
        onChange = (message) => { notifyBar(message); renderPanel(); };
    }, 500);
})();
