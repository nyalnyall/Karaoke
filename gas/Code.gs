/**
 * GitKaraoke Studio - Google Apps Script (GAS) バックエンドAPI
 *
 * スプレッドシートの「拡張機能」>「Apps Script」に貼り付けてデプロイしてください。
 * CORSエラー回避のため、フロントエンドからは text/plain の POST と通常の GET で通信します。
 */

// コンテナバインドスクリプト（スプレッドシートから開いたGAS）の場合は空文字のままでOKです。
// スタンドアロンで作成した場合のみ、対象スプレッドシートのIDを指定してください。
const SPREADSHEET_ID = '';

const SHEET_FAVORITES = 'Favorites';
const SHEET_HISTORY = 'History';

const FAVORITES_HEADERS = ['videoId', 'title', 'channelTitle', 'thumbnail', 'addedAt'];
const HISTORY_HEADERS = ['id', 'videoId', 'title', 'channelTitle', 'thumbnail', 'sungAt'];
const MAX_HISTORY_ROWS = 100;

/**
 * GETリクエストハンドラ: お気に入り・歌唱履歴の一覧取得
 */
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) ? e.parameter.action : 'list';

    if (action === 'ping') {
      return jsonResponse({ status: 'ok', message: 'pong' });
    }

    const ss = getTargetSpreadsheet();
    const favSheet = ensureSheet(ss, SHEET_FAVORITES, FAVORITES_HEADERS);
    const histSheet = ensureSheet(ss, SHEET_HISTORY, HISTORY_HEADERS);

    if (action === 'diagnose') {
      return jsonResponse({
        status: 'ok',
        spreadsheetName: ss.getName(),
        favoritesCount: Math.max(0, favSheet.getLastRow() - 1),
        historyCount: Math.max(0, histSheet.getLastRow() - 1),
      });
    }

    const favorites = readRowsAsObjects(favSheet, FAVORITES_HEADERS).reverse();
    const history = readRowsAsObjects(histSheet, HISTORY_HEADERS).reverse().slice(0, MAX_HISTORY_ROWS);

    return jsonResponse({
      status: 'ok',
      favorites: favorites,
      history: history,
    });
  } catch (err) {
    return jsonResponse({
      status: 'error',
      message: err.message || String(err),
    });
  }
}

/**
 * POSTリクエストハンドラ: お気に入り登録/削除、歌唱履歴追加/クリア
 */
function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error('リクエストボディが空です');
    }

    const payload = JSON.parse(e.postData.contents);
    const action = payload.action;

    if (action === 'ping') {
      return jsonResponse({ status: 'ok', action: 'ping', message: 'pong' });
    }

    const ss = getTargetSpreadsheet();

    if (action === 'addFavorite') {
      const song = payload.song || {};
      if (!song.videoId) {
        throw new Error('videoId が指定されていません');
      }

      const sheet = ensureSheet(ss, SHEET_FAVORITES, FAVORITES_HEADERS);
      deleteRowsByColumnValue(sheet, 1, String(song.videoId));

      sheet.appendRow([
        String(song.videoId),
        String(song.title || ''),
        String(song.channelTitle || ''),
        String(song.thumbnail || ''),
        String(song.addedAt || new Date().toISOString()),
      ]);

      return jsonResponse({ status: 'ok', action: 'addFavorite' });
    }

    if (action === 'removeFavorite') {
      const videoId = String(payload.videoId || '');
      if (!videoId) {
        throw new Error('videoId が指定されていません');
      }

      const sheet = ensureSheet(ss, SHEET_FAVORITES, FAVORITES_HEADERS);
      deleteRowsByColumnValue(sheet, 1, videoId);

      return jsonResponse({ status: 'ok', action: 'removeFavorite' });
    }

    if (action === 'addHistory') {
      const entry = payload.entry || {};
      if (!entry.videoId) {
        throw new Error('videoId が指定されていません');
      }

      const sheet = ensureSheet(ss, SHEET_HISTORY, HISTORY_HEADERS);
      sheet.appendRow([
        String(entry.id || Utilities.getUuid()),
        String(entry.videoId),
        String(entry.title || ''),
        String(entry.channelTitle || ''),
        String(entry.thumbnail || ''),
        String(entry.sungAt || new Date().toISOString()),
      ]);

      trimOldHistoryRows(sheet, MAX_HISTORY_ROWS);

      return jsonResponse({ status: 'ok', action: 'addHistory' });
    }

    if (action === 'clearHistory') {
      const sheet = ensureSheet(ss, SHEET_HISTORY, HISTORY_HEADERS);
      const lastRow = sheet.getLastRow();
      if (lastRow > 1) {
        sheet.deleteRows(2, lastRow - 1);
      }
      return jsonResponse({ status: 'ok', action: 'clearHistory' });
    }

    throw new Error('未対応のアクションです: ' + action);
  } catch (err) {
    return jsonResponse({
      status: 'error',
      message: err.message || String(err),
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 初回セットアップ用（エディタから手動実行しても可）
 */
function setupSheets() {
  const ss = getTargetSpreadsheet();
  ensureSheet(ss, SHEET_FAVORITES, FAVORITES_HEADERS);
  ensureSheet(ss, SHEET_HISTORY, HISTORY_HEADERS);
}

/* =========================================================================
 * Helper Functions
 * ========================================================================= */

function getTargetSpreadsheet() {
  if (SPREADSHEET_ID) {
    return SpreadsheetApp.openById(SPREADSHEET_ID);
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('アクティブなスプレッドシートが見つかりません。SPREADSHEET_ID を設定してください。');
  }
  return active;
}

function ensureSheet(ss, sheetName, headers) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function readRowsAsObjects(sheet, headers) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return [];
  }

  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const result = [];

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    // Skip completely empty rows
    if (row.every(function (cell) { return cell === '' || cell === null; })) {
      continue;
    }
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      const val = row[j];
      obj[headers[j]] = val instanceof Date ? val.toISOString() : String(val);
    }
    result.push(obj);
  }

  return result;
}

function deleteRowsByColumnValue(sheet, colIndex, targetValue) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;

  const values = sheet.getRange(2, colIndex, lastRow - 1, 1).getValues();
  // Delete from bottom to top so row indices do not shift
  for (let i = values.length - 1; i >= 0; i--) {
    if (String(values[i][0]) === targetValue) {
      sheet.deleteRow(i + 2);
    }
  }
}

function trimOldHistoryRows(sheet, maxRows) {
  const lastRow = sheet.getLastRow();
  const dataRows = lastRow - 1;
  if (dataRows > maxRows) {
    const excess = dataRows - maxRows;
    sheet.deleteRows(2, excess);
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
