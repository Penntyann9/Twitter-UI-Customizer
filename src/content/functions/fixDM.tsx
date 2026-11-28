import { getPref } from "@content/settings";
import { renderSolid } from "@content/utils/renderLifecycle";
import type { JSX } from "solid-js";

/*
 * X の DM (XChat) の構造について。
 *
 * 2025年: 旧DM (/messages/...) から XChat (/i/chat/...) に置き換えられ、
 *         data-testid が dm-* / message-<UUID> 系に一新された。
 * 2026年10月: チャット本体が `[data-testid="xchatEmbedRoute"]` に付いた
 *         open な Shadow DOM の中に移された。中身の構造自体は変わっていない。
 * 2026年11月: 寄せ方の指定が flex-start/flex-end から flow-start/flow-end へ、
 *         ラッパーが display:flex から display:grid へ変わった。
 *         綴りを決め打ちすると同じことが繰り返されるため、送信者の判別は
 *         CSS の値ではなく実際の描画位置で行うようにしてある。
 *
 * そのため、
 *   1. 要素の検索は document ではなく Shadow Root に対して行う
 *   2. Shadow Root 内の変化は MutationObserver(光のDOM監視) に伝わらないので、
 *      このファイル側で Shadow Root 専用のオブザーバーを張る
 * の2点が必要になる。Shadow DOM 化されていない環境でも動くよう、
 * ホストが無ければ従来どおり document を探索する。
 *
 * メッセージ1件の構造 (相手・自分で共通):
 *
 *   div[data-testid="message-<UUID>"]      ← justify-content で送信者を判別
 *   ├── div                                 ← 全幅のオーバーレイ
 *   └── div                                 ← アイコン + 本文 のラッパー
 *       ├── div                             ← アイコンのスロット
 *       │                                      グループ: X がアイコンを入れる
 *       │                                      1対1   : 空 (0x0) のまま ←ここに差し込む
 *       └── div                             ← 本文の列
 *           └── div[role="article"]
 *               └── div[data-testid="message-text-<UUID>"]
 *
 * ラッパーには常に 8px のギャップが確保されており、空のスロットも
 * display:none ではなく実際にレイアウトされている。よって中身を入れるだけで
 * 見た目はグループチャットと揃う。
 *
 * なお Shadow DOM の中には外側の CSS が届かないため、
 * アイコンの装飾は CSS ファイルではなくインラインスタイルで指定している。
 */

/** チャット本体を内包する Shadow DOM のホスト */
const EMBED_HOST_SELECTOR = `[data-testid="xchatEmbedRoute"]`;

/** アイコンの一辺の長さ(px)。X がグループチャットで使う値に合わせている。 */
const ICON_SIZE = 32;

/**
 * メッセージ本体につく data-testid。
 * `message-text-` / `message-reaction-button-` / `message-overflow-button-` を除くため、
 * UUID が続くことを確認する。
 */
const MESSAGE_TESTID = /^message-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SearchRoot = Document | ShadowRoot;

interface PartnerInfo {
    /** アイコン画像の URL */
    iconURL: string;
    /** プロフィールページの URL (取得できなければ空文字) */
    profileURL: string;
    /** 表示名 (aria-label 用。取得できなければ空文字) */
    name: string;
}

const IconElement = (info: PartnerInfo): JSX.Element => {
    const image = (
        <img
            src={info.iconURL}
            alt="user avatar"
            draggable={false}
            style={{ width: "100%", height: "100%", "object-fit": "cover", "border-radius": "9999px" }}
        />
    );

    return (
        <div
            class="TUICOriginalContent TUICDMIconBox"
            style={{ width: `${ICON_SIZE}px`, height: `${ICON_SIZE}px`, "flex-shrink": "0", "align-self": "flex-start", "border-radius": "9999px", overflow: "hidden" }}
        >
            {info.profileURL
                ? (
                        <a
                            href={info.profileURL}
                            role="link"
                            aria-label={info.name}
                            style={{ display: "flex", width: "100%", height: "100%", "border-radius": "9999px" }}
                        >
                            {image}
                        </a>
                    )
                : image}
        </div>
    );
};

/** チャット本体の探索ルート。Shadow DOM 化されていればその中、されていなければ document。 */
function getChatRoot(): SearchRoot {
    return document.querySelector(EMBED_HOST_SELECTOR)?.shadowRoot ?? document;
}

/* ------------------------------------------------------------------ *
 * Shadow Root 専用のオブザーバー
 *
 * TUIC 本体の MutationObserver は光の DOM を監視しているため、
 * Shadow Root の中でメッセージが増減しても呼ばれない。
 * ここで張り直して dmPage() を再実行する。
 * ------------------------------------------------------------------ */

let observedRoot: ShadowRoot | null = null;
let shadowObserver: MutationObserver | null = null;
let rerunScheduled = false;

function syncShadowObserver(root: ShadowRoot | null) {
    if (observedRoot === root) return;

    shadowObserver?.disconnect();
    shadowObserver = null;
    observedRoot = root;
    if (!root) return;

    shadowObserver = new MutationObserver(() => {
        // 差し込み自体も変化として検知されるため、1フレームに1回へ間引く。
        // 2回目以降はスロットが埋まっていて何もしないので、ループにはならない。
        if (rerunScheduled) return;
        rerunScheduled = true;
        requestAnimationFrame(() => {
            rerunScheduled = false;
            try {
                dmPage();
            } catch {
                // TUIC 本体のオブザーバー経由の呼び出しと違い、ここは例外を拾う人がいない。
                // X 側の描画と差し込みが競合して一瞬おかしな状態になっても、
                // 未処理の例外でコンソールを汚さないようにする。次の変化で再試行される。
            }
        });
    });
    shadowObserver.observe(root, { childList: true, subtree: true });
}

/** 現在開いているのが「対個人」のチャットかどうか。グループは /i/chat/g<ID> になる。 */
function isPersonalChat(): boolean {
    const id = /^\/i\/chat\/([^/]+)/.exec(location.pathname)?.[1];
    return id != null && !id.startsWith("g");
}

/** 会話ヘッダー(なければ会話一覧)から、相手のアイコンとプロフィールURLを取得する。 */
function getPartnerInfo(root: SearchRoot): PartnerInfo | null {
    const header = root.querySelector(`[data-testid="dm-conversation-header"]`);
    if (header) {
        // 対個人のヘッダーには、相手のプロフィールへ飛ぶリンクの中にアイコンが入っている。
        // グループのヘッダーはアイコンが複数あるうえリンクにならないため、ここで弾かれる。
        const link = [...header.querySelectorAll<HTMLAnchorElement>("a[href]")].find((elem) => elem.querySelector(`img[alt="user avatar"]`));
        const icon = link?.querySelector<HTMLImageElement>(`img[alt="user avatar"]`);
        if (link && icon?.src) {
            return {
                iconURL: icon.src,
                profileURL: link.href,
                name: header.querySelector(`[data-testid="dm-conversation-username"]`)?.textContent?.trim() ?? "",
            };
        }
    }

    // ヘッダーがまだ描画されていない場合は、会話一覧の該当項目から拾う。
    // URL は /i/chat/<A>-<B>、data-testid は dm-conversation-item-<A>:<B> という対応になっている。
    const id = /^\/i\/chat\/([^/]+)/.exec(location.pathname)?.[1];
    if (!id) return null;
    const item = root.querySelector(`[data-testid="${CSS.escape(`dm-conversation-item-${id.replace("-", ":")}`)}"]`);
    const icon = item?.querySelector<HTMLImageElement>(`img[alt="user avatar"]`);
    if (!icon?.src) return null;
    return { iconURL: icon.src, profileURL: "", name: "" };
}

interface MessageParts {
    /** アイコンを入れる空きスロット */
    slot: HTMLElement;
    /** 吹き出しを縦に並べる列 */
    column: Element;
    /** スロットと列を横に並べる親 */
    wrapper: Element;
}

/**
 * メッセージ1件を、アイコンのスロット・本文の列・その親に分解する。
 * 構造が想定と違う場合は null を返し、何もしない。
 */
function getMessageParts(message: Element): MessageParts | null {
    const article = message.querySelector(`[role="article"]`);
    const column = article?.parentElement;
    const wrapper = column?.parentElement;
    if (!column || !wrapper || wrapper === message) return null;

    const slot = wrapper.firstElementChild;
    if (!slot || slot === column) return null;
    return { slot: slot as HTMLElement, column, wrapper };
}

/**
 * 寄せ方を表す CSS の値が「終端側」かどうか。
 *
 * X は 2026年11月に flex-end を flow-end へ書き換えており、綴りを決め打ちすると
 * また折れる。end / right で終わるかどうかだけを見て、綴りの揺れを吸収する。
 * (flex-end, flow-end, end, self-end, right などがすべて該当する)
 */
function isEndAligned(value: string | undefined): boolean {
    return /(?:^|-)(?:end|right)$/.test((value ?? "").trim());
}

/** 寄せ方を表す CSS の値が「始端側」かどうか。(flex-start, flow-start, start, left など) */
function isStartAligned(value: string | undefined): boolean {
    return /(?:^|-)(?:start|left)$/.test((value ?? "").trim());
}

/**
 * 実際に描画されている位置から、行がどちら側に寄っているかを測る。
 * 自分の発言なら true、相手なら false、判断がつかなければ null。
 *
 * CSS のどのプロパティで寄せているかに依存しないため、X が justify-content を
 * やめて grid や margin:auto に変えても結果は変わらない。
 */
function measureIsOwn(message: Element, wrapper: Element): boolean | null {
    const row = message.getBoundingClientRect();
    const box = wrapper.getBoundingClientRect();
    // まだ描画されていない(仮想スクロールで畳まれている等)場合は測れない
    if (row.width <= 0 || box.width <= 0) return null;

    const leftGap = box.left - row.left;
    const rightGap = row.right - box.right;
    // 行幅いっぱいに広がっていて、どちらにも寄っていない場合は判断しない
    if (Math.abs(leftGap - rightGap) < 1) return null;

    const nearRightEdge = rightGap < leftGap;
    // 右から左に書く言語では左右が反転する
    return getComputedStyle(message).direction === "rtl" ? !nearRightEdge : nearRightEdge;
}

/**
 * メッセージの送信者を判定する。確信が持てない場合は "unknown" を返す。
 *
 * 描画位置での判定を主とし、測れないときだけ CSS の値を見る。
 * どちらでも決まらなければ推測せず "unknown" とし、呼び出し側で何もしない。
 * 自分の発言に相手のアイコンを付けてしまう方が、アイコンが出ないことより
 * はるかに悪いため、迷ったら付けない方へ倒している。
 */
function classifySender(message: Element, parts: MessageParts): "own" | "partner" | "unknown" {
    const measured = measureIsOwn(message, parts.wrapper);
    if (measured !== null) return measured ? "own" : "partner";

    for (const value of [getComputedStyle(message).justifyContent, getComputedStyle(parts.column).alignItems]) {
        if (isEndAligned(value)) return "own";
        if (isStartAligned(value)) return "partner";
    }
    return "unknown";
}

function removeIcons(root: SearchRoot) {
    const roots: SearchRoot[] = root === document ? [document] : [root, document];
    for (const target of roots) {
        for (const elem of target.querySelectorAll(".TUICDMIconBox")) {
            elem.remove();
        }
    }
}

export function dmPage() {
    const root = getChatRoot();
    syncShadowObserver(root === document ? null : (root as ShadowRoot));

    if (!getPref("dmPage.showIcon") || !isPersonalChat()) {
        removeIcons(root);
        return;
    }

    const messages = [...root.querySelectorAll(`[data-testid^="message-"]`)].filter((elem) => MESSAGE_TESTID.test(elem.getAttribute("data-testid") ?? ""));
    if (messages.length === 0) return;

    let info: PartnerInfo | null = null;

    for (const message of messages) {
        const parts = getMessageParts(message);
        // スロットに既に何か入っている場合は触らない。
        // (差し込み済み、あるいは X 自身がアイコンを入れている場合)
        if (!parts || parts.slot.childElementCount !== 0) continue;
        // 左右の判定は必ず差し込みの前に行う。差し込むとスロットの幅が変わり、
        // 寄せ方の測定結果がずれてしまうため。
        // 相手の発言だと確信できたときだけ差し込む ("unknown" なら何もしない)。
        if (classifySender(message, parts) !== "partner") continue;

        info ??= getPartnerInfo(root);
        if (!info) return;

        const partner = info;
        message.classList.add("TUICDMIcon");
        renderSolid(() => IconElement(partner), parts.slot);
    }
}
