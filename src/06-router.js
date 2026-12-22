/* ============================================================
 * 06-router.js — Cloudflare Worker entry (fetch + cron scheduled)
 * ============================================================ */
'use strict';

async function workerFetch(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/' || path === '/index.html') {
    return new Response(SETUP_HTML, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  if (path === '/health') {
    return jsonResp({ ok: true, t: new Date().toISOString() });
  }
  if (path.startsWith('/api/')) {
    return handleApi(request, env, path.slice(5));
  }
  return new Response('Not Found', { status: 404 });
}

async function workerScheduled(event, env, ctx) {
  try {
    await runTick(env, { source: 'cron' });
  } catch (e) {
    await pushLog(env, 'tick failed: ' + String((e && e.message) || e), true);
  }
}

export default {
  fetch: workerFetch,
  scheduled: workerScheduled,
};

/* exported for the offline tests */
export {
  TlWriter,
  TlReader,
  tlReadObject,
  tlDecodeResponse,
  encRequest,
  encSendCode,
  encSignIn,
  encSignUp,
  encCheckPassword,
  encGetPassword,
  encRefreshToken,
  encResolveUsername,
  encGetHistory,
  encGetFile,
  encGetChannelMessages,
  encGetMessages,
  encInputPeer,
  encInputChannel,
  encInputFileLocation,
  encLogOut,
  encGetUsersSelf,
  eitaaInvoke,
  eitaaGenerateImei,
  eitaaSendCode,
  planMessage,
  planMedia,
  groupUnits,
  mediaSigOf,
  renderEntities,
  sanitizePlain,
  splitText,
  baleMultipartBody,
  baleSendText,
  runTick,
  parseEitaaUsername,
  jsonLocFromTl,
  jsonLocToTl,
  normalizeChunkSize,
  loadState,
  saveState,
  acquireTickLock,
  releaseTickLock,
  handleApi,
};
