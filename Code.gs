/**
 * ECサイトの注文Webhookを受信し、
 * 対象SKUの商品が含まれている場合に
 * ChatWorkへ通知するスクリプト
 */

/***************
 * 設定（スクリプト プロパティ）
 ***************/
// 設定はスクリプト プロパティに入れる。このファイルには値を書かない（README の「設定」を見る）
const CONFIG_KEYS = [
  "SS_ID",                // スプレッドシートのID
  "SKU_SHEET_NAME",       // A列に通知したいSKUを並べたシートの名前
  "PROCESSED_SHEET_NAME", // 重複防止（無ければ自動で作る）
  "CHATWORK_TOKEN",       // ChatWorkのAPIトークン
  "CHATWORK_ROOM_ID",     // 通知先のルームID
  "WEBHOOK_TOKEN",        // 受け口の合い言葉（英数字と - _ だけで32字以上）
];

const TOKEN_PARAM = "token";                  // 受け口のURLの ?token= の名前
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/; // 合い言葉の決まり
const ERROR_SHEET_NAME = "webhook_error";
const FORMULA_HEAD = /^[=+\-@\t\r\n]/;        // シートで式として読まれうる先頭の文字
const ERROR_NAMES = ["SyntaxError", "TypeError", "RangeError", "ReferenceError", "Exception"];

/***************
 * Webhook受信（ECサイト -> GAS）
 ***************/
function doPost(e) {
  // 合い言葉を確かめるまでは、シート・本文・ChatWork に触らない
  const config = getConfig_();
  if (!config) {
    console.warn("受け口：設定を読めなかったため断りました");
    return forbidden_();
  }

  const missing = missingKeys_(config, CONFIG_KEYS);
  if (missing.length > 0) {
    console.warn("受け口：設定が足りないため断りました（" + missing.join("、") + "）");
    return forbidden_();
  }

  if (!isUsableToken_(config.WEBHOOK_TOKEN)) {
    console.warn("受け口：設定の合い言葉（WEBHOOK_TOKEN）が32字未満か、使えない文字をふくむため断りました");
    return forbidden_();
  }

  const given = (e && e.parameter && typeof e.parameter[TOKEN_PARAM] === "string") ? e.parameter[TOKEN_PARAM] : "";
  if (!given || !safeEqual_(given, config.WEBHOOK_TOKEN)) {
    console.warn("受け口：合い言葉が無いか合わないため断りました");
    return forbidden_();
  }

  // ここから先の失敗は、段階と種類だけを記録する
  let ss = null;
  let stage = "open";

  try {
    ss = SpreadsheetApp.openById(config.SS_ID);

    stage = "parse";
    const body = e && e.postData && e.postData.contents ? e.postData.contents : "";
    const data = body ? JSON.parse(body) : {};

    // 注文ID（重複防止用）
    const orderId = data.id;
    if (!orderId) return ok_();

    // 数でも文字でもない注文IDと、式として読まれうる形の注文IDは、通知も記録もしない
    const isNumberId = typeof orderId === "number";
    const isTextId = typeof orderId === "string" && !FORMULA_HEAD.test(orderId);
    if (!isNumberId && !isTextId) {
      console.warn("受け口：注文 ID の形が正しくないため処理しませんでした");
      return ok_();
    }

    stage = "prepare";

    // processedシート（重複防止）
    const processedSheet = ss.getSheetByName(config.PROCESSED_SHEET_NAME) || ss.insertSheet(config.PROCESSED_SHEET_NAME);
    if (isProcessed_(processedSheet, orderId)) return ok_();

    // SKUマスタ
    const skuSheet = ss.getSheetByName(config.SKU_SHEET_NAME);
    if (!skuSheet) return ok_();
    const targetSkuSet = loadTargetSkuSet_(skuSheet);

    // 注文内の商品（line_items）から「対象SKUだけ」抽出
    const lineItems = Array.isArray(data.line_items) ? data.line_items : [];
    const matchedTitles = [];

    for (const item of lineItems) {
      const sku = item && item.sku ? String(item.sku).trim() : "";
      if (!sku) continue;
      if (targetSkuSet.has(sku)) {
        const title = item.title ? String(item.title).trim() : "";
        const variant = item.variant_title ? String(item.variant_title).trim() : "";

        let displayTitle = title;

        if (variant && variant !== "null") {
          displayTitle += `（${variant}）`;
        }

        if (displayTitle) matchedTitles.push(displayTitle);
      }
    }

    // 対象SKUがなければ何もしない
    if (matchedTitles.length === 0) return ok_();

    // フォーマット用の情報
    const orderDate = formatOrderDate_(data.created_at); // "yyyy-MM-dd HH:mm"
    const orderNumber = data.name ? String(data.name) : "";
    const customerName = buildCustomerName_(data.customer); // "姓名様" or ""（無ければ空）

    // ChatWorkに送るメッセージ
    const message =
      `[info][title]商品が売れました[/title]\n\n` +
      `${matchedTitles.join("\n")}\n\n` +
      `購入日時：${orderDate}\n` +
      `注文番号：${orderNumber}\n` +
      `ご購入者様：${customerName}` +
      `[/info]`;

    // 送信
    stage = "notify";
    sendChatwork_(message, config);

    // 処理済み記録（orderIdだけでOK。必要なら日時も）
    stage = "record";
    processedSheet.appendRow([orderId, new Date(), sheetText_(orderNumber)]);

    return ok_();

  } catch (err) {
    // 失敗の記録には段階と種類だけを残す（受け取った中身・エラーの文は残さない）
    recordError_(ss, stage, err);
    return ContentService.createTextOutput("ERROR").setMimeType(ContentService.MimeType.TEXT);
  }
}

/***************
 * 生存確認
 ***************/
function doGet() {
  return ContentService.createTextOutput("alive");
}

function ok_() {
  return ContentService.createTextOutput("OK").setMimeType(ContentService.MimeType.TEXT);
}

function forbidden_() {
  return ContentService.createTextOutput("FORBIDDEN").setMimeType(ContentService.MimeType.TEXT);
}

/***************
 * 設定の読み込み（スクリプト プロパティ）
 ***************/
function getConfig_() {
  try {
    const props = PropertiesService.getScriptProperties().getProperties();
    const config = {};
    for (const key of CONFIG_KEYS) {
      const value = props[key];
      // 前後の空白を取って空になったら「無い」と同じに扱う
      config[key] = (value === undefined || value === null) ? "" : String(value).trim();
    }
    return config;
  } catch (err) {
    return null;
  }
}

function missingKeys_(config, keys) {
  return keys.filter(key => !config[key]);
}

function isUsableToken_(token) {
  return typeof token === "string" && TOKEN_PATTERN.test(token);
}

/***************
 * 合い言葉の比べ方（長さや一致した位置で、かかる時間が変わらない形）
 ***************/
function safeEqual_(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;

  // どちらも SHA-256 の32バイトにして長さをそろえ、途中で止めずに全部のバイトのちがいをためる
  try {
    const da = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, a, Utilities.Charset.UTF_8);
    const db = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, b, Utilities.Charset.UTF_8);
    // SHA-256 の答えは32バイト。形がちがうときは「合わない」として断る
    if (da.length !== 32 || db.length !== 32) return false;
    let diff = da.length ^ db.length;
    for (let i = 0; i < da.length; i++) {
      diff |= da[i] ^ db[i];
    }
    return diff === 0;
  } catch (err) {
    // ハッシュを作れないときは「合わない」として断る（例外を外に出さない）
    return false;
  }
}

/***************
 * 失敗の記録（日時・種類・段階・エラーの種類だけ）
 ***************/
function recordError_(ss, stage, err) {
  const name = errorName_(err);
  console.error("受け口：処理に失敗しました（段階：" + stage + "／種類：" + name + "）");
  if (!ss) return;

  try {
    const errorSheet = ss.getSheetByName(ERROR_SHEET_NAME) || ss.insertSheet(ERROR_SHEET_NAME);
    errorSheet.appendRow([new Date(), "doPost ERROR", stage, name]);
  } catch (writeErr) {
    console.error("受け口：失敗の記録をシートに書けませんでした");
  }
}

function errorName_(err) {
  const name = (err && typeof err.name === "string") ? err.name : "";
  return ERROR_NAMES.includes(name) ? name : "Error";
}

/***************
 * シートに書く文字（式として読まれうる先頭なら ' を付ける）
 ***************/
function sheetText_(value) {
  if (typeof value === "string" && FORMULA_HEAD.test(value)) return "'" + value;
  return value;
}

/***************
 * SKUマスタ読み込み
 ***************/
function loadTargetSkuSet_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 1) return new Set();

  const values = sheet.getRange(1, 1, lastRow, 1).getValues();
  return new Set(values.flat().map(v => String(v).trim()).filter(v => v));
}

/***************
 * 重複チェック（processedが空でも落ちない版）
 ***************/
function isProcessed_(sheet, orderId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 1) return false;

  const values = sheet.getRange(1, 1, lastRow, 1).getValues().flat();
  return values.includes(orderId);
}

/***************
 * ChatWork送信
 ***************/
function sendChatwork_(bodyText, config) {
  const url = `https://api.chatwork.com/v2/rooms/${config.CHATWORK_ROOM_ID}/messages`;
  const options = {
    method: "post",
    headers: { "X-ChatWorkToken": config.CHATWORK_TOKEN },
    payload: { body: bodyText },
    muteHttpExceptions: true, // 失敗時も例外にせずレスポンス取れる（ログに残したい場合に便利）
  };

  const res = UrlFetchApp.fetch(url, options);

  // 必要なら、失敗レスポンスをエラーとして投げる（今回は運用優先でコメントアウト）
  // const code = res.getResponseCode();
  // if (code < 200 || code >= 300) throw new Error(`ChatWork API Error: ${code} ${res.getContentText()}`);
}

/***************
 * 表示用：購入日フォーマット（日本時間）
 ***************/
function formatOrderDate_(createdAt) {
  if (!createdAt) return "";

  const d = new Date(createdAt);
  // createdAtが不正だと "Invalid Date" になるのでガード
  if (isNaN(d.getTime())) return String(createdAt);

  return Utilities.formatDate(d, "Asia/Tokyo", "yyyy-MM-dd HH:mm");
}

/***************
 * 表示用：お客様名（姓+名+様）
 ***************/
function buildCustomerName_(customer) {
  if (!customer) return "";

  const last = customer.last_name ? String(customer.last_name) : "";
  const first = customer.first_name ? String(customer.first_name) : "";
  const full = (last + first).trim();

  return full ? `${full}様` : "";
}

/***************
 * （任意）ChatWork単体テスト
 ***************/
function testChatwork() {
  const config = getConfig_();
  if (!config) throw new Error("設定を読めませんでした");
  const missing = missingKeys_(config, ["CHATWORK_TOKEN", "CHATWORK_ROOM_ID"]);
  if (missing.length > 0) throw new Error("設定が足りません：" + missing.join("、"));

  const message = "[info][title]テスト通知[/title]GASから直接送信テストです[/info]";
  sendChatwork_(message, config);
}

/***************
 * （補助）合い言葉を作る・作り直す
 * 動かすたびに新しい合い言葉（64字）を作り、スクリプト プロパティ WEBHOOK_TOKEN に保存する
 * 動かすと、古い合い言葉の URL はすぐ使えなくなる。値は画面にもログにも出さない（プロジェクトの設定で確かめる）
 ***************/
function createWebhookToken() {
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
  PropertiesService.getScriptProperties().setProperty("WEBHOOK_TOKEN", token);
  console.log("合い言葉を新しく作り、スクリプト プロパティ WEBHOOK_TOKEN に保存しました。値はプロジェクトの設定で確かめ、ECサイトに登録した URL の token= のあとも替えてください。");
}
