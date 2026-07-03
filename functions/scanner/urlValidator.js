// Validates candidate official URLs without ever downloading full PDF
// content. HEAD first, small ranged GET fallback, classify the result.

'use strict';

const { assertSafeOfficialUrl } = require('./allowlist');

const REQUEST_TIMEOUT_MS = 10000;

// A standard browser UA (matching aqaScanner.js's page-fetch UA) so a WAF
// that blocks unrecognized/"bot-like" clients doesn't turn a legitimate
// validation request into a false-positive RESTRICTED/broken result. The
// distinct suffix keeps the request identifiable in server logs.
const REQUEST_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36 StudyResourceLinkScanner/1.0';

function withTimeout(promise, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { controller, timer, promise: promise(controller.signal).finally(() => clearTimeout(timer)) };
}

async function fetchHead(url, signal) {
  return fetch(url, {
    method: 'HEAD',
    redirect: 'follow',
    signal,
    headers: { 'User-Agent': REQUEST_USER_AGENT }
  });
}

async function fetchSmallGet(url, signal) {
  // Range request so we never pull down a full PDF, just enough to confirm
  // it's reachable and content-type/status look right.
  return fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: {
      'User-Agent': REQUEST_USER_AGENT,
      Range: 'bytes=0-2047'
    }
  });
}

function looksLikePdfPath(url) {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
}

function classifyResponse(response, requestedUrl) {
  const finalUrl = response.url || requestedUrl;
  const httpStatus = response.status;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  let finalHostname;
  try {
    finalHostname = new URL(finalUrl).hostname;
  } catch {
    finalHostname = '';
  }

  // Redirect landed somewhere off the allowlist -> reject regardless of status.
  try {
    assertSafeOfficialUrl(finalUrl);
  } catch (error) {
    return {
      status: 'REJECTED',
      httpStatus,
      contentType,
      finalUrl,
      reason: `Redirected to a non-official domain (${finalHostname}): ${error.message}`
    };
  }

  if (httpStatus === 401 || httpStatus === 403) {
    return { status: 'RESTRICTED', httpStatus, contentType, finalUrl, reason: 'Login or access restriction detected.' };
  }

  if (httpStatus === 404 || httpStatus === 410) {
    return { status: 'BROKEN_LINK', httpStatus, contentType, finalUrl, reason: 'Resource not found.' };
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    const isPdf = contentType.includes('application/pdf') || looksLikePdfPath(finalUrl);
    if (isPdf) {
      return { status: 'VALID_PDF', httpStatus, contentType, finalUrl, linkType: 'OFFICIAL_DIRECT_PDF' };
    }
    if (contentType.includes('text/html')) {
      return { status: 'VALID_PAGE', httpStatus, contentType, finalUrl, linkType: 'OFFICIAL_RESOURCE_PAGE' };
    }
    return { status: 'NEEDS_REVIEW', httpStatus, contentType, finalUrl, reason: 'Unrecognised content-type for a 200 response.' };
  }

  return { status: 'NEEDS_REVIEW', httpStatus, contentType, finalUrl, reason: `Unexpected HTTP status ${httpStatus}.` };
}

/**
 * Validate a single candidate URL. Never downloads a full PDF: HEAD first,
 * and only a small ranged GET if HEAD is inconclusive (some CDNs disallow
 * HEAD on PDF filestores).
 */
async function validateOfficialUrl(rawUrl) {
  assertSafeOfficialUrl(rawUrl);

  try {
    const head = withTimeout(signal => fetchHead(rawUrl, signal), REQUEST_TIMEOUT_MS);
    const headResponse = await head.promise;

    // Some CDNs/WAFs reject HEAD specifically (405/501) or apply stricter
    // bot rules to it than to GET (403) even for a fully public file.
    // Falling back to a small ranged GET avoids misclassifying those as
    // BROKEN_LINK/RESTRICTED when the resource is actually fine.
    if (headResponse.status === 405 || headResponse.status === 501 || headResponse.status === 403) {
      const get = withTimeout(signal => fetchSmallGet(rawUrl, signal), REQUEST_TIMEOUT_MS);
      const getResponse = await get.promise;
      return classifyResponse(getResponse, rawUrl);
    }

    return classifyResponse(headResponse, rawUrl);
  } catch (error) {
    if (error.name === 'AbortError') {
      return { status: 'NEEDS_REVIEW', httpStatus: null, contentType: '', finalUrl: rawUrl, reason: 'Request timed out.' };
    }
    return { status: 'NEEDS_REVIEW', httpStatus: null, contentType: '', finalUrl: rawUrl, reason: error.message };
  }
}

module.exports = { validateOfficialUrl };
