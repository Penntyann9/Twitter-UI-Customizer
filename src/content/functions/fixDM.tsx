import { getPref } from "@content/settings";
import { renderSolid } from "@content/utils/renderLifecycle";
import type { JSX } from "solid-js";

/*
 * 2025年以降の X は DM を「XChat」(/i/chat/...) に置き換えており、
 * 旧 DM ページ (/messages/...) の data-testid は一切存在しない。
 *
 * 新しいメッセージ1件の構造 (相手・自分で共通):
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
 * ラッパーには常に 8px のギャップが確保されているため、
 * 空のスロットを埋めるだけでレイアウトはグループチャットと同じになる。
 */

/** アイコンの一辺の長さ(px)。X がグループチャットで使う値に合わせている。 */
const ICON_SIZE = 32;

/**
 * メッセージ本体につく data-testid。
 * `message-text-` / `message-reaction-button-` / `message-overflow-button-` を除くため、
 * UUID が続くことを確認する。
 */
const MESSAGE_TESTID = /^message-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** 現在開いているのが「対個人」のチャットかどうか。グループは /i/chat/g<ID> になる。 */
function isPersonalChat(): boolean {
    const id = /^\/i\/chat\/([^/]+)/.exec(location.pathname)?.[1];
    return id != null && !id.startsWith("g");
}

/** 会話ヘッダー(なければ左の会話一覧)から、相手のアイコンとプロフィールURLを取得する。 */
function getPartnerInfo(): PartnerInfo | null {
    const header = document.querySelector(`[data-testid="dm-conversation-header"]`);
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

    // ヘッダーがまだ描画されていない場合は、左の会話一覧の該当項目から拾う。
    // URL は /i/chat/<A>-<B>、data-testid は dm-conversation-item-<A>:<B> という対応になっている。
    const id = /^\/i\/chat\/([^/]+)/.exec(location.pathname)?.[1];
    if (!id) return null;
    const item = document.querySelector(`[data-testid="${CSS.escape(`dm-conversation-item-${id.replace("-", ":")}`)}"]`);
    const icon = item?.querySelector<HTMLImageElement>(`img[alt="user avatar"]`);
    if (!icon?.src) return null;
    return { iconURL: icon.src, profileURL: "", name: "" };
}

/**
 * メッセージ1件から、アイコンを入れるスロットを取り出す。
 * 構造が想定と違う場合は null を返し、何もしない。
 */
function getIconSlot(message: Element): HTMLElement | null {
    const article = message.querySelector(`[role="article"]`);
    const column = article?.parentElement;
    const wrapper = column?.parentElement;
    if (!column || !wrapper || wrapper === message) return null;

    const slot = wrapper.firstElementChild;
    if (!slot || slot === column) return null;
    return slot as HTMLElement;
}

/** 自分が送ったメッセージかどうか。X は行の justify-content で左右を出し分けている。 */
function isOwnMessage(message: Element): boolean {
    return getComputedStyle(message).justifyContent === "flex-end";
}

function removeIcons() {
    for (const elem of document.querySelectorAll(".TUICDMIconBox")) {
        elem.remove();
    }
}

export function dmPage() {
    if (!getPref("dmPage.showIcon") || !isPersonalChat()) {
        removeIcons();
        return;
    }

    const messages = [...document.querySelectorAll(`[data-testid^="message-"]`)].filter((elem) => MESSAGE_TESTID.test(elem.getAttribute("data-testid") ?? ""));
    if (messages.length === 0) return;

    let info: PartnerInfo | null = null;

    for (const message of messages) {
        const slot = getIconSlot(message);
        // スロットに既に何か入っている場合は触らない。
        // (差し込み済み、あるいは X 自身がアイコンを入れている場合)
        if (!slot || slot.childElementCount !== 0) continue;
        if (isOwnMessage(message)) continue;

        info ??= getPartnerInfo();
        if (!info) return;

        const partner = info;
        message.classList.add("TUICDMIcon");
        renderSolid(() => IconElement(partner), slot);
    }
}
