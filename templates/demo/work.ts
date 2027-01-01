// デモの実例。短い見せ技（パート）を、曲の小節に合わせて次々につなぐ。
// 下の帯には流れる文字。
//
// この型で外してはいけないのは三つ。
//
//   1. パートの絵は、パートの始まりに一度だけ描く（大きなものは blitter に描かせ、
//      描き上がっていく様子も見せる）。パートの間に動かすのは、パレット、スクロールの
//      帯、スプライトだけ。毎フレームの描画は、流れる文字の一字ぶんだけ。
//   2. パートの切り替えは小節の頭。テンポから一小節のフレーム数を出して数える。
//   3. 切り替えの塗りは一度だけ積み、gfx.busy が下りてから次のパートを描く。
//
// パート: 輪（同心円のパレット回し）、縞（横縞の色を流す）、揺れ（市松を帯ごとに
// 横へずらす）、群れ（スプライト16個の軌跡）。

import { compile, opllVoice, psgVoice, rhythmVoice, type App, type Context, type ScrollBand } from "fantasy-msx";
import type { WorkFactory } from "@fanm/work";

const TEMPO = 150;
const BAR = (3600 / TEMPO) * 4;  // 一小節のフレーム数（96）。テンポは曲に合わせて選ぶ
const PART_BARS = 4;            // 一つのパートの小節数
const FIELD = 196;               // ここより上がパートの絵。下は流れる文字の帯
const BAND = 8;                  // 揺れのパートで、帯一本の高さ
const RAMP = 12;                 // パートの絵に使う色の数。番号は 2〜13
const STRIP = 1;                 // 文字の帯の地の色
const INK = 14;                  // 文字の色
const MESSAGE = "    FANM DEMO  ...  RINGS / STRIPES / WOBBLE / SWARM  ...  " +
    "EVERY PART IS DRAWN ONCE AND MOVED BY THE PALETTE, THE SCROLL AND THE SPRITES  ...  ";

type Part = "rings" | "stripes" | "wobble" | "swarm";
const ORDER: readonly Part[] = ["rings", "stripes", "wobble", "swarm"];

/** 明るさの山。0〜1 を受けて、色の三成分（0〜7）を返す。パートごとに色相を変える。 */
type Tint = (level: number) => readonly [number, number, number];
const TINTS: Readonly<Record<Part, Tint>> = {
    rings: v => [Math.round(7 * v), Math.round(3 * v), Math.round(7 * v * v)],
    stripes: v => [Math.round(7 * v * v), Math.round(6 * v), Math.round(2 + 5 * v)],
    wobble: v => [Math.round(2 + 5 * v), Math.round(2 + 5 * v), Math.round(1 + 3 * v)],
    swarm: v => [Math.round(7 * v), Math.round(7 * v), Math.round(7 * v)]
};

const create: WorkFactory = () => {
    let frame = 0;
    let part = -1;
    let phase: "wipe" | "build" | "run" = "wipe";
    let wiped = false;
    let bands: ScrollBand[] = [];
    let strip: ScrollBand | null = null;
    let letter = 0;                // 次に流す文字

    const song = compile([
        { voice: opllVoice(0), mml: `t${TEMPO} @13 v10 l8 o2 [a a > a < a g g > g < g f f > f < f e e > e < e]2` },
        { voice: psgVoice(0), mml: `t${TEMPO} v10 q5 l16 o5 [a > c e c < a > c e c < g b > d < b g b > d < b f a > c < a f a > c < a e g+ b g+ e g+ b g+]2` },
        { voice: psgVoice(1), mml: `t${TEMPO} v9 q7 l2 o4 [e d c < b >]2` },
        { voice: rhythmVoice(), mml: `t${TEMPO} v11 l8 [c g d g c c d g]4` }
    ]);

    /** 2〜13 の色を、明るさの山が流れるように当てる。shift で山が動く。 */
    function shade({ screen }: Context, tint: Tint, shift: number): void {
        for (let k = 0; k < RAMP; k++) {
            const level = 0.5 + 0.5 * Math.cos(((k + shift) / RAMP) * Math.PI * 2);
            const [r, g, b] = tint(level);
            screen.setColor(2 + k, r, g, b);
        }
    }

    /** パートの絵。始まりに一度だけ積む。 */
    function build(ctx: Context): void {
        const { gfx, sprites } = ctx;
        const name = ORDER[part];
        if (name === "rings") {
            // 大きい円から順に積む。blitter が数十フレームかけて描き上げる。
            for (let r = 96, k = 0; r > 0; r -= 8, k++) gfx.fillCircle(128, 98, r, 2 + (k % RAMP));
        } else if (name === "stripes") {
            for (let y = 0, k = 0; y < FIELD; y += 4, k++) gfx.fillRect(0, y, 256, 4, 2 + (k % RAMP));
        } else if (name === "wobble") {
            // 市松。升は16画素なので、横に256画素ずらしても継ぎ目が出ない。
            for (let y = 0; y < FIELD; y += 16) {
                for (let x = 0; x < 256; x += 16) {
                    const odd = ((x + y) >> 4) & 1;
                    gfx.fillRect(x, y, 16, Math.min(16, FIELD - y), odd ? 2 + RAMP / 2 : 2);
                }
            }
        } else {
            for (let n = 0; n < 16; n++) sprites.set(n, { x: 128, y: 98, pattern: 0, color: ballColors(n) });
            sprites.setActiveCount(16);
        }
    }

    /** 群れの玉。一行ごとに色が違う（V9938 のスプライトは一行一色）。 */
    function ballColors(n: number): number[] {
        return Array.from({ length: 16 }, (_, row) => 2 + ((row + n) % RAMP));
    }

    /** パートの間の動き。描き直さない。 */
    function run(ctx: Context, t: number): void {
        const { sprites } = ctx;
        const name = ORDER[part];
        if (name === "rings") shade(ctx, TINTS.rings, t / 3);
        else if (name === "stripes") shade(ctx, TINTS.stripes, -t / 2);
        else if (name === "wobble") {
            // 市松の二色は山の反対側（2 と 8）なので、山を回すと明暗が入れ替わっていく。
            shade(ctx, TINTS.wobble, t / 20);
            bands.forEach((band, n) => {
                band.x = (Math.round(Math.sin(n * 0.45 + t * 0.07) * 18 + t * 0.5) + 256) & 255;
            });
        } else {
            shade(ctx, TINTS.swarm, t / 4);
            for (let n = 0; n < 16; n++) {
                const a = t * 0.03 + n * 0.39;
                sprites.move(n, Math.round(120 + Math.sin(a * 2) * 100), Math.round(90 + Math.sin(a * 3 + n) * 70));
            }
        }
    }

    function leave({ sprites }: Context): void {
        for (const band of bands) band.x = 0;
        sprites.hideAll();
        sprites.setActiveCount(0);
    }

    /** 流れる文字。右の端から入ってくる位置に、一字ずつ描き足す。 */
    function scroller({ gfx }: Context): void {
        if (!strip) return;
        strip.x = frame & 255;
        if ((frame & 7) !== 0) return;
        // 左の端の8画素は mask で隠れている。そこへ描けば、次の8フレームで右の端から出てくる。
        const x = frame & 255;
        gfx.now.fillRect(x, 200, 8, 8, STRIP);
        gfx.now.text(x + 1, 200, MESSAGE[letter], INK);
        letter = (letter + 1) % MESSAGE.length;
    }

    const app: App = {
        init(ctx) {
            const { screen, scroll, gfx, sprites, bgm } = ctx;
            screen.setMode("G4");
            screen.setColor(0, 0, 0, 0);
            screen.setColor(STRIP, 1, 1, 3);
            screen.setColor(INK, 7, 7, 5);
            screen.setColor(15, 7, 7, 7);
            gfx.now.clear(0);
            gfx.now.fillRect(0, FIELD, 256, 212 - FIELD, STRIP);
            gfx.now.hline(0, FIELD + 1, 256, INK);

            // 揺れのパートのための帯。ほかのパートでは x を 0 にしておく。
            bands = [];
            for (let top = 0; top < FIELD - BAND; top += BAND) bands.push(scroll.split(top, { page: 0 }));
            strip = scroll.split(FIELD, { page: 0, sprites: false });
            scroll.mask = true;

            sprites.setSize(16);
            sprites.setPatternFromBitmap(0, [
                ".....######.....", "...##########...", "..############..", ".##############.",
                ".##############.", "################", "################", "################",
                "################", "################", "################", ".##############.",
                ".##############.", "..############..", "...##########...", ".....######....."
            ]);
            sprites.setActiveCount(0);

            bgm.play(song, { loop: true });
        },

        update(ctx) {
            const { gfx } = ctx;
            frame++;
            const bar = Math.floor(frame / BAR);
            const at = frame % (BAR * PART_BARS);

            // 小節の頭でパートを替える。最初のフレームも替わり目として扱う。
            if (part < 0 || (at === 0 && bar > 0)) {
                if (part >= 0) leave(ctx);
                part = (part + 1) % ORDER.length;
                phase = "wipe";
                wiped = false;
            }
            if (phase === "build") {
                build(ctx);
                phase = "run";
            } else if (phase === "wipe" && wiped && !gfx.busy) {
                phase = "build";
            }
            if (phase === "run") run(ctx, at);
            scroller(ctx);
        },

        draw({ gfx }) {
            // 替わり目の塗りは一度だけ積む。偶数の座標なので三フレームほどで終わる。
            if (phase === "wipe" && !wiped) {
                gfx.fillRect(0, 0, 256, FIELD, 0);
                wiped = true;
            }
        }
    };
    return app;
};

export default create;
