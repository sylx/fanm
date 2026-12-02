// 盤上遊戯の実例。二人が交互に石を置く、小さな升目の陣取り。
//
// この型で外してはいけないのは三つ。
//
//   1. 時間は手番で進む。一手ごとに「考える → 指す → 盤が応える」を見せ、
//      応え（石が寝返る）が終わるまで次の手番に進まない。
//   2. 盤の状態は自分の配列に持つ。置ける升も、寝返りも、勝ち負けも配列から決める。
//      画面から読まない。
//   3. 描くのは変わった升だけ。石一つは gfx.now の小さな円。盤を丸ごと描き直すのは
//      一局の切れ目だけで、それも blitter に任せる。
//
// 決まり: 自分の石と八方で接する空き升に置ける。置いた石と縦横で接する相手の石は、
// 縦横の四方に自分の石が二つ以上あれば、こちらの色に寝返る。置けなければ一回休み。
// 二人とも置けなくなったら、石の多いほうの勝ち。
//
// 考えている間は、升を指す枠（スプライト）が候補の升をいくつか眺めてから指す。

import { BUTTON, compile, opllVoice, psgVoice, rhythmVoice, type App, type Context, type Player } from "fantasy-msx";
import type { WorkFactory } from "@fanm/work";

const SIZE = 8;              // 盤の升の数（縦横）
const CELL = 22;             // 一升の画素
const LEFT = 12;             // 盤の左上
const TOP = 16;
const STONE = 8;             // 石の半径
const PANEL = 200;           // 右の欄の左端
const IDLE = 600;            // 人が離れてから機械に戻すまで（10秒）
const LOOK = 9;              // 機械が一つの候補を眺めるフレーム数
const TURN = 7;              // 寝返り一つにかけるフレーム数
const EMPTY = -1;

// 色の番号
const BG = 0;
const WOOD = 1;
const GRID = 2;
const TEXT = 15;
const DIM = 14;

const ORTH_STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const RING_STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

/** 升ごとの隣。縦横（ORTH）と八方（RING）。変わらないので最初に一度だけ作る。 */
function neighbours(steps: readonly (readonly [number, number])[]): number[][] {
    const out: number[][] = [];
    for (let i = 0; i < SIZE * SIZE; i++) {
        const x = i % SIZE;
        const y = (i - x) / SIZE;
        out.push(steps
            .filter(([dx, dy]) => x + dx >= 0 && y + dy >= 0 && x + dx < SIZE && y + dy < SIZE)
            .map(([dx, dy]) => (y + dy) * SIZE + x + dx));
    }
    return out;
}
const ORTH = neighbours(ORTH_STEPS);
const RING = neighbours(RING_STEPS);

const centreX = (i: number) => LEFT + (i % SIZE) * CELL + CELL / 2;
const centreY = (i: number) => TOP + Math.floor(i / SIZE) * CELL + CELL / 2;
/** 盤の中心からの遠さ。癖に使う。 */
const spread = (i: number) => Math.abs((i % SIZE) - 3.5) + Math.abs(Math.floor(i / SIZE) - 3.5);

/** 一人。stone と shine は石の色と光の色（パレットの番号）。 */
interface Side {
    readonly id: Player;
    readonly name: string;
    readonly stone: number;
    readonly shine: number;
    /** 升の好み。0 の側は真ん中を、1 の側は縁を好む。 */
    readonly taste: (i: number) => number;
    human: boolean;
    idle: number;
    wins: number;
}

type Phase = "think" | "turn" | "pass" | "over" | "wipe";

const create: WorkFactory = env => {
    const board = new Int8Array(SIZE * SIZE).fill(EMPTY);
    const sides: Side[] = [
        { id: 0, name: "BLUE", stone: 3, shine: 4, taste: i => -0.3 * spread(i), human: false, idle: 0, wins: 0 },
        { id: 1, name: "RUST", stone: 5, shine: 6, taste: i => 0.3 * spread(i), human: false, idle: 0, wins: 0 }
    ];
    let turn = 0;
    let opener = 1;          // その局で先に指す側。局ごとに替える
    let phase: Phase = "think";
    let wait = 0;
    let looks: number[] = []; // 機械が眺める升の順。最後が指す手
    let decided = false;     // この手番で、機械が手を選んだか
    let turning: number[] = []; // これから寝返る石
    let cursor = 27;
    let wiped = false;
    let shown = "";
    let note = "";           // 下の一行（一回休み、勝ち）

    const theme = compile([
        { voice: opllVoice(0), mml: "t96 @3 v12 l2 o3 [c e- f g]2" },
        { voice: psgVoice(0), mml: "t96 v9 q6 l8 o5 [g r e- r f g r4 c r d e- r2]2" },
        { voice: rhythmVoice(), mml: "t96 v8 l4 [c g g g]4" }
    ]);

    /** 置ける升の一覧。 */
    function moves(id: number): number[] {
        const out: number[] = [];
        for (let i = 0; i < board.length; i++) {
            if (board[i] === EMPTY && RING[i].some(n => board[n] === id)) out.push(i);
        }
        return out;
    }

    /** i に置いたら寝返る相手の石。 */
    function turned(i: number, id: number): number[] {
        const out: number[] = [];
        for (const n of ORTH[i]) {
            if (board[n] !== 1 - id) continue;
            let own = 0;
            for (const m of ORTH[n]) if (m === i || board[m] === id) own++;
            if (own >= 2) out.push(n);
        }
        return out;
    }

    /**
     * 機械の手。一手先の寝返りの数に、癖と少しの乱数を足して選ぶ。
     * 選ぶ前に、次点の升を一つか二つ眺める（迷いを見せる）。
     */
    function choose(id: number): number[] {
        const scored = moves(id)
            .map(i => ({ i, score: 1 + 1.2 * turned(i, id).length + sides[id].taste(i) + env.random() * 0.9 }))
            .sort((a, b) => b.score - a.score);
        const others = scored.slice(1, 4).map(s => s.i);
        const glance = others.filter(() => env.random() < 0.5);
        return [...glance, scored[0].i];
    }

    function stone({ gfx }: Context, i: number, id: number): void {
        const x = centreX(i);
        const y = centreY(i);
        gfx.now.fillCircle(x, y, STONE, sides[id].stone);
        gfx.now.fillCircle(x - 3, y - 3, 2, sides[id].shine);
    }

    function aim({ sprites }: Context): void {
        sprites.set(0, { x: centreX(cursor) - 8, y: centreY(cursor) - 8, pattern: 0, color: sides[turn].shine });
    }

    /** 盤の線と、最初の四つの石。一局の始まりに gfx.now で描く。 */
    function newGame(ctx: Context): void {
        const { gfx } = ctx;
        board.fill(EMPTY);
        for (let k = 0; k <= SIZE; k++) {
            gfx.now.hline(LEFT, TOP + k * CELL, SIZE * CELL + 1, GRID);
            gfx.now.vline(LEFT + k * CELL, TOP, SIZE * CELL + 1, GRID);
        }
        for (const [i, id] of [[27, 0], [36, 0], [28, 1], [35, 1]] as const) {
            board[i] = id;
            stone(ctx, i, id);
        }
        opener = 1 - opener;
        turn = opener;
        note = "";
        startTurn(ctx);
    }

    function startTurn(ctx: Context): void {
        if (moves(turn).length === 0) {
            if (moves(1 - turn).length === 0) {
                gameOver(ctx);
                return;
            }
            note = `${sides[turn].name} PASS`;
            phase = "pass";
            wait = 50;
            ctx.bgm.effect(psgVoice(2), "t150 v12 l16 o3 c < g");
            return;
        }
        phase = "think";
        decided = false;
        looks = [];
        wait = 0;
        if (board[cursor] !== EMPTY) cursor = moves(turn)[0];
        aim(ctx);
    }

    function place(ctx: Context, i: number): void {
        board[i] = turn;
        stone(ctx, i, turn);
        turning = turned(i, turn);
        note = "";
        ctx.bgm.effect(psgVoice(2), `t150 v13 l32 o${4 + turn} c${turning.length ? " e g" : ""}`);
        phase = "turn";
        wait = TURN;
    }

    function gameOver({ bgm }: Context): void {
        const count = sides.map(s => board.filter(v => v === s.id).length);
        if (count[0] === count[1]) note = "DRAW";
        else {
            const winner = count[0] > count[1] ? sides[0] : sides[1];
            winner.wins++;
            note = `${winner.name} WINS`;
        }
        bgm.effect(psgVoice(2), "t150 v14 l16 o5 c e g > c4");
        phase = "over";
        wait = 200;
    }

    /** 人の手。触った側だけ人に渡し、しばらく触られなければ機械に戻す。 */
    function listen({ input }: Context, side: Side): void {
        const { x, y } = input.axis(side.id);
        if (x !== 0 || y !== 0 || input.btn(BUTTON.A, side.id)) {
            side.human = true;
            side.idle = 0;
        } else if (side.human && ++side.idle > IDLE) {
            side.human = false;
            if (side.id === turn) decided = false;
        }
    }

    function think(ctx: Context): void {
        const side = sides[turn];
        const { input, bgm } = ctx;
        if (side.human) {
            const dx = (input.btnp(BUTTON.RIGHT, side.id) ? 1 : 0) - (input.btnp(BUTTON.LEFT, side.id) ? 1 : 0);
            const dy = (input.btnp(BUTTON.DOWN, side.id) ? 1 : 0) - (input.btnp(BUTTON.UP, side.id) ? 1 : 0);
            if (dx || dy) {
                const x = Math.max(0, Math.min(SIZE - 1, (cursor % SIZE) + dx));
                const y = Math.max(0, Math.min(SIZE - 1, Math.floor(cursor / SIZE) + dy));
                cursor = y * SIZE + x;
                aim(ctx);
            }
            if (input.btnp(BUTTON.A, side.id)) {
                if (moves(turn).includes(cursor)) place(ctx, cursor);
                else bgm.effect(psgVoice(2), "t150 v10 l32 o2 c c");
            }
            return;
        }
        if (!decided) {
            looks = choose(turn);
            decided = true;
            wait = LOOK;
        }
        if (--wait > 0) return;
        const next = looks.shift();
        if (next === undefined) {
            place(ctx, cursor);
            return;
        }
        cursor = next;
        aim(ctx);
        wait = LOOK;
    }

    /** 右の欄と下の一行。変わったときだけ描く。 */
    function panel({ gfx }: Context): void {
        const lines = sides.map(s => {
            const mark = phase !== "over" && phase !== "wipe" && turn === s.id ? ">" : " ";
            const count = String(board.filter(v => v === s.id).length).padStart(2, " ");
            return [`${mark}${s.name}`, ` ${count} ${s.human ? "YOU" : "CPU"}`, ` ${"*".repeat(Math.min(s.wins, 8))}`];
        });
        const all = JSON.stringify(lines) + note;
        if (all === shown) return;
        shown = all;
        gfx.now.fillRect(PANEL, TOP, 56, 100, BG);
        lines.forEach((rows, n) => rows.forEach((row, k) => {
            gfx.now.text(PANEL, TOP + 4 + n * 48 + k * 11, row, k === 0 ? sides[n].shine : k === 1 ? TEXT : DIM);
        }));
        gfx.now.fillRect(PANEL, 180, 56, 10, BG);
        gfx.now.text(PANEL, 181, note, TEXT);
    }

    const app: App = {
        init(ctx) {
            const { screen, gfx, sprites, bgm } = ctx;
            screen.setMode("G4");
            screen.setColor(BG, 1, 1, 1);
            screen.setColor(WOOD, 5, 4, 2);
            screen.setColor(GRID, 2, 1, 0);
            screen.setColor(3, 1, 2, 6);
            screen.setColor(4, 5, 6, 7);
            screen.setColor(5, 6, 2, 1);
            screen.setColor(6, 7, 6, 3);
            screen.setColor(DIM, 3, 3, 3);
            screen.setColor(TEXT, 7, 7, 7);
            gfx.now.clear(BG);
            gfx.now.fillRect(LEFT, TOP, SIZE * CELL + 2, SIZE * CELL + 2, WOOD);

            sprites.setSize(16);
            sprites.setPatternFromBitmap(0, [
                "####........####", "#..............#", "#..............#", "#..............#",
                "................", "................", "................", "................",
                "................", "................", "................", "................",
                "#..............#", "#..............#", "#..............#", "####........####"
            ]);
            sprites.setActiveCount(1);

            newGame(ctx);
            panel(ctx);
            bgm.play(theme, { loop: true });
        },

        update(ctx) {
            const { gfx } = ctx;
            for (const side of sides) listen(ctx, side);

            if (phase === "think") think(ctx);
            else if (phase === "turn") {
                // 寝返りは一つずつ。全部終わってから次の手番。
                if (--wait <= 0) {
                    const next = turning.shift();
                    if (next === undefined) {
                        turn = 1 - turn;
                        startTurn(ctx);
                    } else {
                        board[next] = turn;
                        stone(ctx, next, turn);
                        wait = TURN;
                    }
                }
            } else if (phase === "pass") {
                if (--wait <= 0) {
                    turn = 1 - turn;
                    startTurn(ctx);
                }
            } else if (phase === "over") {
                if (--wait <= 0) {
                    phase = "wipe";
                    wiped = false;
                    ctx.sprites.hide(0);
                }
            } else if (phase === "wipe" && wiped && !gfx.busy) {
                newGame(ctx);
            }
            panel(ctx);
        },

        draw({ gfx }) {
            // 盤を空ける塗りは一度だけ積む。偶数の座標なので数フレームで終わる。
            if (phase === "wipe" && !wiped) {
                gfx.fillRect(LEFT, TOP, SIZE * CELL + 2, SIZE * CELL + 2, WOOD);
                wiped = true;
            }
        }
    };
    return app;
};

export default create;
