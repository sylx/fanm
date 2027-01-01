// 描き上げの実例。何も無い画面に、一枚の風景を一筆ずつ描き上げる。
// 描き終えたら少し眺めさせ、光の色を移してから、次の一枚を前の絵の上に描いていく。
//
// この型で外してはいけないのは三つ。
//
//   1. 絵は最初に筆の表（strokes）として組んでおく。何を、どの順で、何色で描くか。
//      段取りはこの表の並びそのもので、何秒目に何を描くかは決めていない。
//   2. 筆は一つずつ blitter に渡す。前の筆が描き終わる（gfx.pending が 0 になる）まで
//      次を積まない。描いている最中が見せ場なので、gfx.now は使わない。
//   3. 筆の位置を見せる。ペン先のスプライトが、いま描いている筆のところへ動き、
//      その色に染まる。
//
// 層の順: 空の帯 → 星と天体 → 遠い尾根 → 遠い稜線 → 近い尾根（右から） → 近い稜線
//         → 水面 → 映り込み → 木。

import { compile, opllVoice, psgVoice, type App, type Context } from "fantasy-msx";
import type { WorkFactory } from "@fanm/work";

type RGB = readonly [number, number, number];

type Stroke =
    | { readonly kind: "rect"; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly c: number }
    | { readonly kind: "circle"; readonly x: number; readonly y: number; readonly r: number; readonly c: number }
    | { readonly kind: "line"; readonly x: number; readonly y: number; readonly x1: number; readonly y1: number; readonly c: number };

interface Layer {
    readonly strokes: readonly Stroke[];
    /** 層を描き終えてから、次の層に入るまでの間（フレーム）。 */
    readonly pause: number;
}

// 色番号の役。中身（光の色）は場面ごとに替わる。
const SKY = 1;                    // 1〜5 が空の濃淡
const ORB = 6;
const FAR = 7;                    // 7 が遠い尾根、8 がその稜線
const NEAR = 9;                   // 9 が近い尾根、10 がその稜線
const WATER = 11;                 // 11 が水、12 が映り込み
const LEAF = 13;
const TRUNK = 14;
const WHITE = 15;

const HORIZON = 152;
const SHORE = 172;
const STROKE_FRAMES = 2;          // 筆と筆の間。blitter が速い小さな筆も、目で追える速さにする
const HOLD = 300;                 // 描き上げたあと眺めさせる長さ
const FADE = 90;                  // 光の色を次の場面へ移す長さ

/** 光の色。空の五段、天体、遠い尾根と稜線、近い尾根と稜線、水と映り込み、葉、幹。 */
const LIGHTS: readonly (readonly RGB[])[] = [
    [[1, 1, 3], [2, 1, 4], [4, 2, 4], [6, 3, 3], [7, 5, 3], [7, 7, 5], [3, 2, 4], [4, 3, 4], [1, 2, 2], [2, 3, 2], [2, 2, 4], [5, 4, 5], [0, 2, 1], [2, 1, 1]],
    [[2, 4, 7], [3, 5, 7], [4, 5, 7], [5, 6, 7], [6, 7, 7], [7, 7, 6], [3, 4, 6], [4, 5, 6], [1, 4, 1], [2, 5, 2], [1, 3, 6], [5, 6, 7], [0, 3, 0], [3, 2, 1]],
    [[2, 1, 3], [4, 1, 3], [6, 2, 2], [7, 4, 1], [7, 6, 2], [7, 3, 1], [3, 1, 3], [4, 2, 3], [1, 1, 2], [2, 1, 2], [3, 1, 3], [7, 4, 2], [1, 0, 1], [1, 0, 0]],
    [[0, 0, 1], [0, 0, 2], [1, 1, 2], [1, 1, 3], [2, 2, 3], [6, 6, 5], [1, 1, 2], [1, 2, 3], [0, 1, 1], [1, 1, 1], [0, 1, 2], [3, 3, 4], [0, 1, 0], [1, 1, 0]]
];

const create: WorkFactory = env => {
    let frame = 0;
    let light = Math.floor(env.random() * LIGHTS.length);
    let layers: Layer[] = [];
    let layer = 0;
    let index = 0;
    let wait = 0;
    let phase: "paint" | "hold" | "fade" = "paint";
    let timer = 0;
    let from: readonly RGB[] = [];
    let queued: Stroke | null = null;
    const pen = { x: 128, y: 100, tx: 128, ty: 100, color: WHITE };

    const song = compile([
        { voice: opllVoice(0), mml: "t72 @11 v11 l8 o4 [c e g > c < b g e d  c f a > c < a f d < b >]2" },
        { voice: opllVoice(1), mml: "t72 @3 v12 l2 o3 [c < g > f g]2" },
        { voice: psgVoice(0), mml: "t72 v5 q8 l1 o5 [e d c d]2" }
    ]);

    /** 尾根の形。正弦を三つ重ね、起動と場面ごとに位相と高さを選び直す。 */
    function ridge(base: number, height: number): (x: number) => number {
        const f = [0.011 + env.random() * 0.01, 0.03 + env.random() * 0.02, 0.09 + env.random() * 0.04];
        const p = f.map(() => env.random() * Math.PI * 2);
        const a = [height, height * 0.4, height * 0.12];
        return x => Math.round(base - a.reduce((sum, amp, k) => sum + amp * (0.5 + 0.5 * Math.sin(x * f[k] + p[k])), 0));
    }

    /** 一枚ぶんの筆の表を組む。 */
    function compose(): Layer[] {
        const out: Layer[] = [];
        const rect = (x: number, y: number, w: number, h: number, c: number): Stroke => ({ kind: "rect", x, y, w, h, c });
        const line = (x: number, y: number, x1: number, y1: number, c: number): Stroke => ({ kind: "line", x, y, x1, y1, c });

        // 空。上から下へ、六画素の帯を五段の濃淡で。偶数の座標なので一本ずつは速い。
        const sky: Stroke[] = [];
        for (let y = 0, n = 0; y < HORIZON; y += 6, n++) sky.push(rect(0, y, 256, Math.min(6, HORIZON - y), SKY + Math.min(4, Math.floor(n * 5 / 26))));
        out.push({ strokes: sky, pause: 30 });

        // 夜なら星を先に打ち、天体を一つ。大きな円は blitter が数フレームかけて描く。
        const sky2: Stroke[] = [];
        if (light === 3) {
            for (let n = 0; n < 40; n++) sky2.push(rect(Math.floor(env.random() * 128) * 2, Math.floor(env.random() * 50) * 2, 2, 2, WHITE));
        }
        sky2.push({ kind: "circle", x: 40 + Math.floor(env.random() * 176), y: 30 + Math.floor(env.random() * 50), r: 10 + Math.floor(env.random() * 18), c: ORB });
        out.push({ strokes: sky2, pause: 40 });

        // 遠い尾根。左から右へ四画素の縦の短冊で埋め、あとで稜線をなぞる。
        const far = ridge(HORIZON - 20, 60);
        const farFill: Stroke[] = [];
        const farEdge: Stroke[] = [];
        for (let x = 0; x < 256; x += 4) {
            farFill.push(rect(x, far(x), 4, SHORE - far(x), FAR));
            farEdge.push(line(x, far(x), x + 4, far(x + 4), FAR + 1));
        }
        out.push({ strokes: farFill, pause: 20 }, { strokes: farEdge, pause: 40 });

        // 近い尾根。こんどは右から左へ。
        const near = ridge(SHORE - 6, 40);
        const nearFill: Stroke[] = [];
        const nearEdge: Stroke[] = [];
        for (let x = 252; x >= 0; x -= 4) {
            nearFill.push(rect(x, near(x), 4, SHORE - near(x), NEAR));
            nearEdge.push(line(x + 4, near(x + 4), x, near(x), NEAR + 1));
        }
        out.push({ strokes: nearFill, pause: 20 }, { strokes: nearEdge, pause: 40 });

        // 水面と映り込み。
        const water: Stroke[] = [];
        for (let y = SHORE; y < 212; y += 2) water.push(rect(0, y, 256, 2, WATER));
        out.push({ strokes: water, pause: 20 });
        const glints: Stroke[] = [];
        for (let n = 0; n < 24; n++) {
            const y = SHORE + 4 + Math.floor(env.random() * 18) * 2;
            glints.push(rect(Math.floor(env.random() * 120) * 2, y, 6 + Math.floor(env.random() * 8) * 2, 1, WATER + 1));
        }
        out.push({ strokes: glints, pause: 40 });

        // 木。近い尾根の上に、幹を一本、葉を円三つ。
        const trees: Stroke[] = [];
        const count = 4 + Math.floor(env.random() * 5);
        for (let n = 0; n < count; n++) {
            const x = 12 + Math.floor(env.random() * 116) * 2;
            const y = near(x) + 2;
            const s = 3 + Math.floor(env.random() * 3);
            trees.push(rect(x, y - s * 3, 2, s * 3, TRUNK));
            trees.push({ kind: "circle", x: x + 1, y: y - s * 4, r: s + 1, c: LEAF });
            trees.push({ kind: "circle", x: x - s + 1, y: y - s * 3, r: s, c: LEAF });
            trees.push({ kind: "circle", x: x + s + 1, y: y - s * 3, r: s, c: LEAF });
        }
        out.push({ strokes: trees, pause: 0 });
        return out;
    }

    function apply({ screen }: Context, colors: readonly RGB[]): void {
        colors.forEach(([r, g, b], n) => screen.setColor(SKY + n, r, g, b));
    }

    const mix = (a: RGB, b: RGB, t: number): RGB =>
        [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];

    /** ペン先が向かう所。筆の真ん中か、線なら書き始め。 */
    function aim(stroke: Stroke): void {
        if (stroke.kind === "rect") {
            pen.tx = stroke.x + Math.min(stroke.w, 64) / 2;
            pen.ty = stroke.y;
        } else {
            pen.tx = stroke.x;
            pen.ty = stroke.y;
        }
        pen.color = stroke.c;
    }

    function begin(): void {
        layers = compose();
        layer = 0;
        index = 0;
        wait = 20;
        phase = "paint";
    }

    const app: App = {
        init(ctx) {
            const { screen, gfx, sprites, bgm } = ctx;
            screen.setMode("G4");
            screen.setColor(0, 0, 0, 0);
            screen.setColor(WHITE, 7, 7, 7);
            apply(ctx, LIGHTS[light]);
            gfx.now.clear(0);

            sprites.setSize(8);
            // ペン先（筆の色に染まる）と、軸（白）。
            sprites.setPatternFromBitmap(0, [
                "........", "........", "........", "........",
                "........", "..##....", ".###....", "##......"
            ]);
            sprites.setPatternFromBitmap(1, [
                "......##", ".....###", "....###.", "...###..",
                "..###...", "........", "........", "........"
            ]);
            sprites.set(0, { x: pen.x, y: pen.y, pattern: 0, color: pen.color });
            sprites.set(1, { x: pen.x, y: pen.y, pattern: 1, color: WHITE });
            sprites.setActiveCount(2);

            bgm.play(song, { loop: true });
            begin();
        },

        update(ctx) {
            const { gfx, sprites, bgm } = ctx;
            frame++;

            if (phase === "paint") {
                if (wait > 0) {
                    wait--;
                } else if (!queued && gfx.pending === 0) {
                    const strokes = layers[layer].strokes;
                    queued = strokes[index];
                    aim(queued);
                    sprites.set(0, { x: Math.round(pen.x), y: Math.round(pen.y), pattern: 0, color: pen.color });
                    if (index === 0) bgm.effect(psgVoice(2), `t120 v9 l16 o5 ${"cdegab"[layer % 6]}`);
                    wait = STROKE_FRAMES;
                    if (++index >= strokes.length) {
                        index = 0;
                        wait = layers[layer].pause;
                        if (++layer >= layers.length) {
                            phase = "hold";
                            timer = HOLD;
                            pen.tx = 240;
                            pen.ty = 200;
                        }
                    }
                }
            } else if (phase === "hold") {
                if (--timer <= 0) {
                    phase = "fade";
                    timer = FADE;
                    from = LIGHTS[light];
                    light = (light + 1 + Math.floor(env.random() * (LIGHTS.length - 1))) % LIGHTS.length;
                }
            } else {
                // 描いた絵はそのまま、光の色だけを次の場面へ寄せる。寄せ終えたら、その上に次の一枚。
                timer--;
                const t = 1 - timer / FADE;
                const to = LIGHTS[light];
                if (frame % 6 === 0 || timer <= 0) {
                    apply(ctx, from.map((c, n) => mix(c, to[n], t)));
                }
                if (timer <= 0) begin();
            }

            pen.x += (pen.tx - pen.x) * 0.25;
            pen.y += (pen.ty - pen.y) * 0.25;
            const x = Math.max(0, Math.min(248, Math.round(pen.x)));
            const y = Math.max(0, Math.min(204, Math.round(pen.y) - 6));
            sprites.move(0, x, y);
            sprites.move(1, x, y);
        },

        draw({ gfx }) {
            if (!queued) return;
            const s = queued;
            if (s.kind === "rect") gfx.fillRect(s.x, s.y, s.w, s.h, s.c);
            else if (s.kind === "circle") gfx.fillCircle(s.x, s.y, s.r, s.c);
            else gfx.line(s.x, s.y, s.x1, s.y1, s.c);
            queued = null;
        }
    };
    return app;
};

export default create;
