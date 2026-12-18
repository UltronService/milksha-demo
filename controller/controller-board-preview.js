/**
 * Embedded board preview iframe URL and 1080×1920 scaling.
 */
(function (root) {
  'use strict';

  const QMS = (root.QMS = root.QMS || {});
  QMS.Controller = QMS.Controller || {};

  const BOARD_FRAME_WIDTH = 1080;
  const BOARD_FRAME_HEIGHT = 1920;
  const PROD_BOARD_URL_BASE = 'https://ultronservice.github.io/milksha-demo/';

  /**
   * @param {string} storeId
   * @returns {string}
   */
  function buildCloudBoardPreviewUrl(storeId) {
    const id = encodeURIComponent(String(storeId || '').trim());
    const base = PROD_BOARD_URL_BASE.replace(/\/?$/, '/');
    return base + '?mode=cloud&motion=on&store=' + id;
  }

  /**
   * @param {string} storeId
   * @param {string} controllerHref
   * @returns {string}
   */
  function buildDemoBoardPreviewHref(storeId, controllerHref) {
    const id = encodeURIComponent(String(storeId || '').trim());
    if (typeof URL !== 'undefined' && controllerHref) {
      try {
        const url = new URL('../index.html', String(controllerHref));
        url.searchParams.set('demo', '1');
        url.searchParams.set('mode', 'local');
        url.searchParams.set('orientation', 'portrait');
        url.searchParams.set('motion', 'on');
        url.searchParams.set('store', String(storeId || '').trim());
        return url.href;
      } catch (e) {
        /* fall through */
      }
    }
    return (
      '../index.html?demo=1&mode=local&orientation=portrait&motion=on&store=' + id
    );
  }

  /**
   * @param {string} storeId
   * @param {{ previewDemo?: boolean, controllerHref?: string }} opts
   * @returns {string}
   */
  function pickBoardPreviewSrc(storeId, opts) {
    if (opts && opts.previewDemo) {
      return buildDemoBoardPreviewHref(storeId, opts.controllerHref || '');
    }
    return buildCloudBoardPreviewUrl(storeId);
  }

  /**
   * @param {{ scalerWidth: number, viewportHeight: number, scalerTop: number, panelBottom?: number }} m
   * @returns {number}
   */
  function computeBoardPreviewScale(m) {
    const width = Number(m.scalerWidth);
    if (!Number.isFinite(width) || width <= 0) {
      return 0;
    }
    const scalerTop = Number(m.scalerTop) || 0;
    const viewportRoom = Math.max(160, Number(m.viewportHeight) - scalerTop - 12);
    let panelRoom = viewportRoom;
    const panelBottom = Number(m.panelBottom);
    if (Number.isFinite(panelBottom) && panelBottom > scalerTop) {
      panelRoom = Math.min(viewportRoom, Math.max(120, panelBottom - scalerTop - 8));
    }
    const scaleByWidth = width / BOARD_FRAME_WIDTH;
    const scaleByHeight = panelRoom / BOARD_FRAME_HEIGHT;
    return Math.min(scaleByWidth, scaleByHeight);
  }

  QMS.Controller.BoardPreview = {
    BOARD_FRAME_WIDTH: BOARD_FRAME_WIDTH,
    BOARD_FRAME_HEIGHT: BOARD_FRAME_HEIGHT,
    PROD_BOARD_URL_BASE: PROD_BOARD_URL_BASE,
    buildCloudBoardPreviewUrl: buildCloudBoardPreviewUrl,
    buildDemoBoardPreviewHref: buildDemoBoardPreviewHref,
    pickBoardPreviewSrc: pickBoardPreviewSrc,
    computeBoardPreviewScale: computeBoardPreviewScale,
  };
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : global);