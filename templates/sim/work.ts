// 箱庭の実例。升目の林が、決まりだけで育ち、燃え、灰になり、また芽吹く。
//
// この型で外してはいけないのは三つ。
//
//   1. 段取りを書かない。何秒目に何が起きるかは決めていない。決めてあるのは
//      一升ごとの決まり（隣が燃えていれば燃え移る、灰はいつか土に戻る）と、
//      最初の並びだけ。何が起きるかは、決まりを回した結果として出てくる。
//   2. 一歩ごとに、変わった升だけを描く。升の状態は配列に持ち、画面から読まない。
//      描くのは gfx.now の 4x4 の塗りで、一歩で変わる升は多くても数百。
//   3. 止まりきらない。火が長く絶えたら、どこかに雷を落とす。全部が同じ状態に
//      落ち着いてしまう決まりなら、外から少しだけ揺する手を用意しておく。
//
// 風の向きは 20 秒ほどで気まぐれに替わり、燃え広がる形を変える。煙はスプライト。

import { compile, opllVoice, psgVoice, type App, type Context } from "fantasy-msx";
import type { WorkFactory } from "@fanm/work";

const CELL = 4;
const W = 64;                     // 256 / 4
const H = 53;                     // 212 / 4
const STEP = 3;                   // 三フレームに一歩

// 升の状態。
const GROUND = 0;
const SPROUT = 1;
const YOUNG = 2;
const OLD = 3;
const FIRE = 4;
const EMBER = 5;
const ASH = 6;
const WATER = 7;

/** 燃え移りやすさ。芽はほとんど燃えず、古い木はほぼ必ず燃える。 */
const CATCH = [0, 0.12, 0.45, 0.85];

const SMOKE = 6;                  // 煙のスプライトの数
const SPARK = SMOKE;              // 雷のスプライトの番号

const create: WorkFactory = env => {
    let frame = 0;
    let quiet = 0;                // 燃える升が一つも無かった歩数
    let burning = 0;
    const wind = { x: 1, y: 0, next: 1200 };
    let cells = new Uint8Array(W * H);
    let next = new Uint8Array(W * H);
    const changed: number[] = [];
    const smoke = Array.from({ length: SMOKE }, () => ({ x: 0, y: -16, age: 99 }));
    let spark = 0;                // 雷の残り表示フレーム
    let sparkAt = { x: 0, y: 0 };

    const song = compile([
        { voice: opllVoice(0), mml: "t84 @4 v12 l2 o4 [e. d4 c < a > d. c4 < b g >]2" },
        { voice: opllVoice(1), mml: "t84 @14 v11 l1 o2 [a f g e]2" },
        { voice: psgVoice(0), mml: "t84 v6 q4 l8 o5 [r e r a r g r e  r d r g r e r c]4" }
    ]);

    const at = (x: number, y: number) => cells[y * W + x];

    /** 起動のたびに違う林。川を一本か二本、くねらせて通す（燃え止まる所になる）。 */
    function seed(): void {
        for (let i = 0; i < W * H; i++) {
            const r = env.random();
            cells[i] = r < 0.3 ? OLD : r < 0.5 ? YOUNG : r < 0.6 ? SPROUT : GROUND;
        }
        const rivers = 1 + Math.floor(env.random() * 2);
        for (let n = 0; n < rivers; n++) {
            let x = Math.floor(env.random() * W);
            for (let y = 0; y < H; y++) {
                x = Math.max(1, Math.min(W - 2, x + Math.floor(env.random() * 3) - 1));
                cells[y * W + x] = WATER;
                cells[y * W + x + 1] = WATER;
            }
        }
    }

    /** 状態から色。火は三色のどれかにしておくと、三色を回すだけで揺らめく。 */
    function colorOf(i: number): number {
        switch (cells[i]) {
            case GROUND: return 1;
            case SPROUT: return 2;
            case YOUNG: return 3;
            case OLD: return 4;
            case FIRE: return 5 + ((i * 7) % 3);
            case EMBER: return 8;
            case ASH: return 9;
            default: return 10 + (i % 2);
        }
    }

    /** 隣が燃えているか。風上の隣は燃え移りやすい。返すのは燃え移る確からしさの倍率。 */
    function heat(x: number, y: number): number {
        let h = 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || at(nx, ny) !== FIRE) continue;
            // 火が (dx, dy) の側にある。風がそちらから吹いていれば強く効く。
            h += 1 - 0.6 * (dx * wind.x + dy * wind.y);
        }
        return h;
    }

    /** 一歩。全部の升を決まりで進め、変わった升を覚えておく。 */
    function step(): void {
        burning = 0;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                const s = cells[i];
                let t = s;
                const r = env.random();
                if (s === GROUND) {
                    // 林のそばほど芽が出やすい。
                    const near = (x > 0 && at(x - 1, y) === OLD ? 1 : 0) + (x < W - 1 && at(x + 1, y) === OLD ? 1 : 0)
                        + (y > 0 && at(x, y - 1) === OLD ? 1 : 0) + (y < H - 1 && at(x, y + 1) === OLD ? 1 : 0);
                    if (r < 0.0008 + near * 0.006) t = SPROUT;
                } else if (s === SPROUT || s === YOUNG || s === OLD) {
                    const h = heat(x, y);
                    if (h > 0 && r < CATCH[s] * Math.min(1, h)) t = FIRE;
                    else if (s === SPROUT && r > 0.985) t = YOUNG;
                    else if (s === YOUNG && r > 0.992) t = OLD;
                } else if (s === FIRE) {
                    burning++;
                    if (r < 0.3) t = EMBER;
                } else if (s === EMBER) {
                    if (r < 0.08) t = ASH;
                } else if (s === ASH) {
                    if (r < 0.006) t = GROUND;
                }
                next[i] = t;
                if (t !== s) changed.push(i);
            }
        }
        [cells, next] = [next, cells];
    }

    /** 雷。古い木を探して火を付ける。探しても無ければ若い木でよい。 */
    function strike(ctx: Context): void {
        for (let tries = 0; tries < 200; tries++) {
            const x = Math.floor(env.random() * W);
            const y = Math.floor(env.random() * H);
            const s = at(x, y);
            if (s === OLD || (tries > 100 && s === YOUNG)) {
                cells[y * W + x] = FIRE;
                changed.push(y * W + x);
                spark = 24;
                sparkAt = { x: x * CELL - 2, y: Math.max(0, y * CELL - 12) };
                ctx.bgm.effect(psgVoice(2), "t150 v15 l64 o3 c < c < c");
                return;
            }
        }
    }

    function moveSmoke({ sprites }: Context): void {
        smoke.forEach((puff, n) => {
            puff.age++;
            if (puff.y < 0) puff.age = 99;
            if (puff.age > 90) {
                sprites.move(n, 0, 212);
                return;
            }
            if (frame % 4 === 0) {
                puff.x += wind.x;
                puff.y += wind.y - 1;
            }
            // 年を取るほど暗い灰へ。パターンはそのまま、色だけ替える。
            if (puff.age % 30 === 0) sprites.set(n, { x: puff.x, y: puff.y, pattern: 0, color: 12 + Math.min(2, puff.age / 30) });
            else sprites.move(n, puff.x, puff.y);
        });
    }

    /** 燃えている升から煙を一つ上げる。 */
    function puff(): void {
        const free = smoke.find(p => p.age > 90);
        if (!free) return;
        for (let tries = 0; tries < 40; tries++) {
            const i = Math.floor(env.random() * W * H);
            if (cells[i] !== FIRE) continue;
            free.x = (i % W) * CELL - 4;
            free.y = Math.floor(i / W) * CELL - 8;
            free.age = 0;
            return;
        }
    }

    const app: App = {
        init(ctx) {
            const { screen, gfx, sprites, bgm } = ctx;
            screen.setMode("G4");
            screen.setPalette([
                [0, 0, 0], [2, 1, 0], [3, 5, 1], [1, 4, 1],
                [0, 3, 1], [7, 2, 0], [7, 5, 0], [7, 7, 2],
                [4, 1, 0], [2, 2, 2], [1, 2, 5], [2, 3, 6],
                [5, 5, 5], [4, 4, 4], [3, 3, 3], [7, 7, 7]
            ]);
            seed();
            for (let i = 0; i < W * H; i++) gfx.now.fillRect((i % W) * CELL, Math.floor(i / W) * CELL, CELL, CELL, colorOf(i));

            sprites.setSize(8);
            sprites.setPatternFromBitmap(0, [
                "..###...", ".#####..", "#######.", "#######.",
                ".######.", "..####..", "........", "........"
            ]);
            sprites.setPatternFromBitmap(1, [
                "....#...", "...#....", "..##....", ".####...",
                "...##...", "...#....", "..#.....", ".#......"
            ]);
            for (let n = 0; n < SMOKE; n++) sprites.set(n, { x: 0, y: 212, pattern: 0, color: 12 });
            sprites.set(SPARK, { x: 0, y: 212, pattern: 1, color: 15 });
            sprites.setActiveCount(SMOKE + 1);

            bgm.play(song, { loop: true });
            strike(ctx);
        },

        update(ctx) {
            const { screen, sprites } = ctx;
            frame++;

            // 火の三色を回す。燃えている升は一つも描き直さずに揺らめく。
            if (frame % 4 === 0) {
                const flames: [number, number, number][] = [[7, 2, 0], [7, 5, 0], [7, 7, 2]];
                for (let k = 0; k < 3; k++) {
                    const [r, g, b] = flames[(k + (frame >> 2)) % 3];
                    screen.setColor(5 + k, r, g, b);
                }
            }
            if (frame % 40 === 0) {
                const odd = (frame / 40) % 2;
                screen.setColor(10, 1, 2 + odd, 5);
                screen.setColor(11, 2, 3 - odd, 6);
            }

            if (--wind.next <= 0) {
                const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1]];
                const [x, y] = dirs[Math.floor(env.random() * dirs.length)];
                wind.x = x;
                wind.y = y;
                wind.next = 900 + Math.floor(env.random() * 900);
            }

            if (frame % STEP === 0) {
                step();
                quiet = burning ? 0 : quiet + 1;
                // 雷はめったに落ちない。火が長く絶えたときだけ、必ず落とす。
                if (env.random() < 0.002 || quiet > 240) {
                    strike(ctx);
                    quiet = 0;
                }
            }
            if (burning && frame % 20 === 0) puff();
            moveSmoke(ctx);

            if (spark > 0) {
                spark--;
                sprites.move(SPARK, sparkAt.x, spark > 0 && (spark & 4) ? sparkAt.y : 212);
            }
        },

        draw({ gfx }) {
            // 変わった升だけ。gfx.now の小さな塗りなので、積み残しは出ない。
            for (const i of changed) gfx.now.fillRect((i % W) * CELL, Math.floor(i / W) * CELL, CELL, CELL, colorOf(i));
            changed.length = 0;
        }
    };
    return app;
};

export default create;
