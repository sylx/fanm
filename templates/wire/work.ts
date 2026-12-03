// 線画立体の実例。点を三次元で持ち、回して、遠近をつけて、線で描く。
//
// この型で外してはいけないのは三つ。
//
//   1. 二重バッファで一コマずつ作る。描くページを消し、線を積み、blitter が描き終えて
//      から flip で見せる。毎フレームではなく、描き終わるたびに一コマ。描き終わる前に
//      次を積まない（gfx.busy を見る）。
//   2. 消すのは、そのページに前に描いた範囲だけ。ページごとに範囲を覚えておく。
//      画面全体を消すと、それだけでコマが半分になる。消す範囲は偶数の座標にそろえる。
//   3. 回転は時刻（フレーム数）から決める。コマの数から決めると、線が多い形ほど
//      回りが遅くなる。
//
// G6 は横 512 画素で、一画素の幅が高さの半分。x を二倍して形をつぶさないようにする。
// 動くもののうち、星だけはスプライト。こちらは毎フレーム動く。

import { compile, opllVoice, psgVoice, rhythmVoice, type App, type Context } from "fantasy-msx";
import type { WorkFactory } from "@fanm/work";

type Point = readonly [number, number, number];
type Edge = readonly [number, number];

interface Solid {
    readonly name: string;
    readonly points: readonly Point[];
    readonly edges: readonly Edge[];
    /** 近い線、中ほどの線、遠い線の色 [r, g, b]。 */
    readonly tint: readonly (readonly [number, number, number])[];
}

const TEMPO = 100;
const BAR = (3600 / TEMPO) * 4;      // 一小節のフレーム数（144）
const HOLD = BAR * 4;                // 一つの形を見せる長さ
const GROW = 40;                     // 形が出てくるまでのフレーム数
const CX = 256;                      // 形の中心（G6 の画素）
const CY = 104;
const FOCAL = 210;                   // 遠近の強さ
const DISTANCE = 5;                  // 目から形の中心まで
const WINDOW = { x: 16, y: 16, width: 480, height: 180 } as const;   // 線を描いてよい窓
const NEAR = 2;                      // 近い線の色の番号。3 が中ほど、4 が遠い
const STARS = 10;

/** 正多角形の輪。y の高さに n 個の点。 */
function ring(n: number, radius: number, y: number): Point[] {
    return Array.from({ length: n }, (_, k) => {
        const a = (k / n) * Math.PI * 2;
        return [Math.cos(a) * radius, y, Math.sin(a) * radius] as const;
    });
}

/** 輪を一つずつ閉じる辺と、上下の輪の同じ番号をつなぐ辺。 */
function loops(n: number, rings: number): Edge[] {
    const out: Edge[] = [];
    for (let r = 0; r < rings; r++) {
        for (let k = 0; k < n; k++) {
            out.push([r * n + k, r * n + ((k + 1) % n)]);
            if (r + 1 < rings) out.push([r * n + k, (r + 1) * n + k]);
        }
    }
    return out;
}

const SOLIDS: readonly Solid[] = [
    {
        name: "CUBE",
        points: [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
        edges: [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]],
        tint: [[7, 7, 7], [4, 5, 7], [1, 2, 5]]
    },
    {
        name: "OCTA",
        points: [[1.4, 0, 0], [-1.4, 0, 0], [0, 1.4, 0], [0, -1.4, 0], [0, 0, 1.4], [0, 0, -1.4]],
        edges: [[0, 2], [0, 3], [0, 4], [0, 5], [1, 2], [1, 3], [1, 4], [1, 5], [2, 4], [4, 3], [3, 5], [5, 2]],
        tint: [[7, 7, 4], [6, 4, 1], [3, 1, 1]]
    },
    {
        name: "SPIRE",
        points: [...ring(4, 1.1, 1.2), ...ring(4, 0.8, -0.1), [0, -1.6, 0]],
        edges: [...loops(4, 2), [4, 8], [5, 8], [6, 8], [7, 8]],
        tint: [[5, 7, 5], [2, 5, 3], [1, 2, 2]]
    },
    {
        name: "DRUM",
        points: [...ring(12, 1.3, -0.45), ...ring(12, 1.3, 0.45)],
        edges: loops(12, 2),
        tint: [[7, 6, 7], [5, 3, 6], [2, 1, 3]]
    }
];

const create: WorkFactory = env => {
    let frame = 0;
    let shown = -1;                  // 窓の上に名前を描いた形
    let ready = false;               // 描き終えたら見せるコマがあるか
    /** ページごとの、前に描いた範囲。次にそのページへ描く前に、ここだけ消す。 */
    const boxes: ({ x: number; y: number; width: number; height: number } | null)[] = [null, null];
    const stars = Array.from({ length: STARS }, () => ({ x: env.random() * 256, y: 20 + env.random() * 170, speed: 0.2 + env.random() * 0.6 }));

    const song = compile([
        { voice: opllVoice(0), mml: `t${TEMPO} @12 v11 l1 o3 c e- f d` },
        { voice: opllVoice(1), mml: `t${TEMPO} @12 v12 l1 o4 g g a- f+` },
        { voice: psgVoice(0), mml: `t${TEMPO} v8 q4 l16 o5 [c g > c < g e- g > c < g]2 [c a- > c < a- f a- > c < a-]2 [d a > d < a f+ a > d < a]2 [d g b g d g b g]2` },
        { voice: rhythmVoice(), mml: `t${TEMPO} v9 l4 [c g d g]4` }
    ]);

    const solidAt = (f: number) => Math.floor(f / HOLD) % SOLIDS.length;

    /** 窓の上の名前。二枚のページの両方に描く（どちらが見えていても出ているように）。 */
    function label({ screen, gfx }: Context, n: number): void {
        const solid = SOLIDS[n];
        const back = screen.drawPage;
        for (const page of [0, 1]) {
            screen.setDrawPage(page);
            gfx.now.fillRect(WINDOW.x, 4, 160, 10, 0);
            gfx.now.text(WINDOW.x, 5, `SOLID ${n + 1}/${SOLIDS.length}  ${solid.name}`, 15);
        }
        screen.setDrawPage(back);
        solid.tint.forEach(([r, g, b], k) => screen.setColor(NEAR + k, r, g, b));
    }

    /** 一コマ。点を回して写し、線を積む。積んだ範囲を返す。 */
    function sketch({ gfx }: Context, solid: Solid, f: number): { x: number; y: number; width: number; height: number } {
        const t = f % HOLD;
        const scale = Math.min(1, t / GROW);
        const ay = f * 0.021;
        const ax = f * 0.013;
        const cy = Math.cos(ay), sy = Math.sin(ay), cx = Math.cos(ax), sx = Math.sin(ax);
        const xs: number[] = [];
        const ys: number[] = [];
        const zs: number[] = [];
        for (const [px, py, pz] of solid.points) {
            // y 軸まわり、x 軸まわりの順に回す。
            const x1 = px * cy + pz * sy;
            const z1 = -px * sy + pz * cy;
            const y2 = py * cx - z1 * sx;
            const z2 = py * sx + z1 * cx;
            const depth = FOCAL * scale / (z2 + DISTANCE);
            xs.push(Math.round(CX + x1 * depth * 2));
            ys.push(Math.round(CY + y2 * depth));
            zs.push(z2);
        }
        gfx.setClip(WINDOW.x, WINDOW.y, WINDOW.width, WINDOW.height);
        for (const [a, b] of solid.edges) {
            // 奥の線ほど暗く。z は手前が負。
            const z = (zs[a] + zs[b]) / 2;
            const color = z < -0.4 ? NEAR : z < 0.4 ? NEAR + 1 : NEAR + 2;
            gfx.line(xs[a], ys[a], xs[b], ys[b], color);
        }
        gfx.resetClip();

        // 消す範囲。偶数にそろえ、窓からはみ出さないようにする。
        const left = Math.max(WINDOW.x, (Math.min(...xs) & ~1) - 2);
        const top = Math.max(WINDOW.y, Math.min(...ys) - 1);
        const right = Math.min(WINDOW.x + WINDOW.width, ((Math.max(...xs) + 2) & ~1) + 2);
        const bottom = Math.min(WINDOW.y + WINDOW.height, Math.max(...ys) + 2);
        return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    }

    const app: App = {
        init(ctx) {
            const { screen, gfx, sprites, bgm } = ctx;
            screen.setMode("G6");
            screen.setColor(0, 0, 0, 1);
            screen.setColor(1, 1, 1, 3);
            screen.setColor(5, 3, 3, 4);
            screen.setColor(15, 6, 6, 7);
            screen.useDoubleBuffer();
            // 窓の枠は両方のページに一度だけ。
            for (const page of [0, 1]) {
                screen.setDrawPage(page);
                gfx.now.clear(0);
                gfx.now.rect(WINDOW.x - 2, WINDOW.y - 2, WINDOW.width + 4, WINDOW.height + 4, 1);
            }
            screen.setDrawPage(1);

            sprites.setSize(8);
            sprites.setPatternFromBitmap(0, ["........", "........", "........", "...#....", "........", "........", "........", "........"]);
            stars.forEach((s, n) => sprites.set(n, { x: Math.round(s.x), y: Math.round(s.y), pattern: 0, color: 5 }));
            sprites.setActiveCount(STARS);

            bgm.play(song, { loop: true });
        },

        update({ sprites }) {
            frame++;
            stars.forEach((s, n) => {
                s.x = (s.x + 256 - s.speed) % 256;
                sprites.move(n, Math.round(s.x), Math.round(s.y));
            });
        },

        draw(ctx) {
            const { screen, gfx } = ctx;
            const n = solidAt(frame);
            if (n !== shown) {
                shown = n;
                label(ctx, n);
            }
            // 前のコマを blitter が描き終えるまで待つ。終えたら見せて、裏で次を作る。
            if (gfx.busy) return;
            if (ready) screen.flip();
            const page = screen.drawPage;
            const old = boxes[page];
            if (old && old.width > 0 && old.height > 0) gfx.fillRect(old.x, old.y, old.width, old.height, 0);
            boxes[page] = sketch(ctx, SOLIDS[n], frame);
            ready = true;
        }
    };
    return app;
};

export default create;
