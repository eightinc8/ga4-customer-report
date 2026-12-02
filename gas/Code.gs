/**
 * GA4 週次レポート自動取得 & VPS送信スクリプト
 *
 * 【設定手順】
 * 1. Google Apps Script で新規プロジェクトを作成
 * 2. このコードを貼り付け
 * 3. スクリプトプロパティに以下を設定:
 *    - VPS_API_URL: https://ga4kanri.customer8.jp/api/reports/push
 *    - VPS_API_KEY: VPS側の.envに設定したGAS_API_KEYと同じ値
 *    - SPREADSHEET_ID: 顧客管理スプレッドシートのID
 * 4. Google Analytics Data API を有効化（サービス追加）
 * 5. トリガーを設定（毎週月曜 9:00-10:00 に実行）
 */

// ===== メイン処理 =====

/**
 * 週次レポートを全顧客分取得してVPSに送信
 * トリガーからこの関数を呼び出す
 */
function weeklyReport() {
  const customers = getCustomersFromSheet();

  customers.forEach(function (customer) {
    if (customer.status !== '有効') return;

    try {
      const report = fetchGA4Data(customer.propertyId, customer);
      pushToVPS(customer.propertyId, report);
      logResult(customer.companyName, '成功', '');

      // SEOページ分析（失敗しても週次レポートには影響させない）
      try {
        runSeoAnalysis(customer, report.weekStart, report.weekEnd);
      } catch (se) {
        logResult(customer.companyName, 'SEO分析失敗', se.message);
      }
    } catch (e) {
      logResult(customer.companyName, '失敗', e.message);
      Logger.log('Error for ' + customer.companyName + ': ' + e.message);
    }
  });
}

// ===== スプレッドシート連携 =====

/**
 * スプレッドシートから顧客一覧を取得
 * シート「顧客一覧」のフォーマット:
 * A列: 会社名 | B列: ログインID | C列: GA4プロパティID | D列: ステータス
 */
function getCustomersFromSheet() {
  var props = PropertiesService.getScriptProperties();
  var ssId = props.getProperty('SPREADSHEET_ID');
  var ss = SpreadsheetApp.openById(ssId);
  var sheet = ss.getSheetByName('顧客一覧');

  if (!sheet) {
    throw new Error('「顧客一覧」シートが見つかりません');
  }

  var data = sheet.getDataRange().getValues();
  var customers = [];

  // 1行目はヘッダー、2行目からデータ
  // A:会社名 B:ログインID C:GA4プロパティID D:ステータス E:サイトURL(Search Console用)
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] && data[i][2]) {
      customers.push({
        companyName: data[i][0],
        loginId: data[i][1],
        propertyId: String(data[i][2]),
        status: data[i][3] || '有効',
        siteUrl: data[i][4] || ''
      });
    }
  }

  return customers;
}

/**
 * 顧客一覧をVPSのDBに同期
 * 手動実行用: スプレッドシートの内容をVPSに反映
 */
function syncCustomersToVPS() {
  var customers = getCustomersFromSheet();
  Logger.log('同期対象: ' + customers.length + '件');
  customers.forEach(function (c) {
    Logger.log('  - ' + c.companyName + ' (Property: ' + c.propertyId + ')');
  });
}

// ===== GA4 Data API =====

/**
 * GA4からデータを取得（今週 + 先週）
 */
function fetchGA4Data(propertyId, customer, refDate) {
  // refDate を渡すと「その日を今日とみなして」直前の1週間を取得する（欠けた週の取り直し用）
  var today = refDate ? new Date(refDate.getTime()) : new Date();
  var dayOfWeek = today.getDay();

  // 今週の月曜日を基準にする
  var thisMonday = new Date(today);
  thisMonday.setDate(today.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));

  // 先週の範囲
  var lastMonday = new Date(thisMonday);
  lastMonday.setDate(thisMonday.getDate() - 7);
  var lastSunday = new Date(thisMonday);
  lastSunday.setDate(thisMonday.getDate() - 1);

  // 先々週の範囲
  var prevMonday = new Date(lastMonday);
  prevMonday.setDate(lastMonday.getDate() - 7);
  var prevSunday = new Date(lastMonday);
  prevSunday.setDate(lastMonday.getDate() - 1);

  // 今週分（先週の月〜日）
  var currentData = runGA4Report(propertyId, formatDate(lastMonday), formatDate(lastSunday));
  // 先々週分
  var previousData = runGA4Report(propertyId, formatDate(prevMonday), formatDate(prevSunday));

  // 流入元別セッション
  var trafficSources = getTrafficSources(propertyId, formatDate(lastMonday), formatDate(lastSunday));
  var prevTrafficSources = getTrafficSources(propertyId, formatDate(prevMonday), formatDate(prevSunday));

  // 人気ページTOP20（前週PV・URL付き）+ PV推移（過去8週）
  var topPages = getTopPages(propertyId, formatDate(lastMonday), formatDate(lastSunday),
                             formatDate(prevMonday), formatDate(prevSunday), customer.siteUrl || '');
  var trendStart = new Date(lastMonday);
  trendStart.setDate(lastMonday.getDate() - 49); // 8週前の月曜
  var weekKeys = [];
  for (var w = 0; w < 8; w++) {
    var wk = new Date(trendStart);
    wk.setDate(trendStart.getDate() + w * 7);
    weekKeys.push(formatDate(wk));
  }
  var trendMap = getPageTrends(propertyId, topPages.map(function(p) { return p.path; }),
                               formatDate(trendStart), formatDate(lastSunday));
  topPages.forEach(function(p) {
    var m = trendMap[p.path] || {};
    p.trend = weekKeys.map(function(k) { return m[k] || 0; });
  });

  // 登録ページの詳細計測
  var trackedPages = [];
  var trackedList = getTrackedPathsFromVPS(propertyId);
  if (trackedList.length > 0) {
    var trackedPaths = trackedList.map(function(t) { return t.path; });
    var curMetrics = getTrackedPageMetrics(propertyId, trackedPaths, formatDate(lastMonday), formatDate(lastSunday));
    var prevMetrics = getTrackedPageMetrics(propertyId, trackedPaths, formatDate(prevMonday), formatDate(prevSunday));
    var trackedTrend = getPageTrends(propertyId, trackedPaths, formatDate(trendStart), formatDate(lastSunday));

    trackedPages = trackedList.map(function(t) {
      var cur = curMetrics[t.path] || { views: 0, bounceRate: 0, avgEngagementTime: 0, scrollRate: 0 };
      var prev = prevMetrics[t.path] || { views: 0, bounceRate: 0, avgEngagementTime: 0, scrollRate: 0 };
      var tm = trackedTrend[t.path] || {};
      return {
        path: t.path,
        label: t.label || '',
        url: buildPageUrl(customer.siteUrl || '', t.path),
        views: cur.views,
        prevViews: prev.views,
        bounceRate: cur.bounceRate,
        prevBounceRate: prev.bounceRate,
        avgEngagementTime: cur.avgEngagementTime,
        prevAvgEngagementTime: prev.avgEngagementTime,
        scrollRate: cur.scrollRate,
        prevScrollRate: prev.scrollRate,
        trend: weekKeys.map(function(k) { return tm[k] || 0; })
      };
    });
  }

  // ゴールデン経路（ファネル）
  var funnelData = [];
  var funnelSteps = getFunnelFromVPS(propertyId);
  if (funnelSteps.length > 0) {
    var curCounts = getFunnelMetrics(propertyId, funnelSteps, formatDate(lastMonday), formatDate(lastSunday));
    var prevCounts = getFunnelMetrics(propertyId, funnelSteps, formatDate(prevMonday), formatDate(prevSunday));
    funnelData = funnelSteps.map(function(s, i) {
      return { label: s.label, type: s.step_type, value: s.step_value, users: curCounts[i], prevUsers: prevCounts[i] };
    });
  }

  return {
    weekStart: formatDate(lastMonday),
    weekEnd: formatDate(lastSunday),
    sessions: currentData.sessions,
    pageviews: currentData.pageviews,
    usersCount: currentData.usersCount,
    bounceRate: currentData.bounceRate,
    avgSessionDuration: currentData.avgSessionDuration,
    newUsers: currentData.newUsers,
    returningUsers: currentData.returningUsers,
    prevSessions: previousData.sessions,
    prevPageviews: previousData.pageviews,
    prevUsersCount: previousData.usersCount,
    prevBounceRate: previousData.bounceRate,
    prevAvgSessionDuration: previousData.avgSessionDuration,
    prevNewUsers: previousData.newUsers,
    prevReturningUsers: previousData.returningUsers,
    topPages: topPages,
    topKeywords: getTopKeywords(customer.siteUrl || '', formatDate(lastMonday), formatDate(lastSunday)),
    trafficSources: trafficSources,
    prevTrafficSources: prevTrafficSources,
    trackedPages: trackedPages,
    funnelData: funnelData
  };
}

/**
 * GA4 Data API でレポートを取得
 */
function runGA4Report(propertyId, startDate, endDate) {
  var request = AnalyticsData.Properties.runReport({
    dateRanges: [{ startDate: startDate, endDate: endDate }],
    metrics: [
      { name: 'sessions' },
      { name: 'screenPageViews' },
      { name: 'totalUsers' },
      { name: 'bounceRate' },
      { name: 'averageSessionDuration' },
      { name: 'newUsers' },
      { name: 'activeUsers' }
    ]
  }, 'properties/' + propertyId);

  if (!request.rows || request.rows.length === 0) {
    return {
      sessions: 0,
      pageviews: 0,
      usersCount: 0,
      bounceRate: 0,
      avgSessionDuration: 0,
      newUsers: 0,
      returningUsers: 0
    };
  }

  var values = request.rows[0].metricValues;
  var newUsers = parseInt(values[5].value) || 0;
  var activeUsers = parseInt(values[6].value) || 0;
  return {
    sessions: parseInt(values[0].value) || 0,
    pageviews: parseInt(values[1].value) || 0,
    usersCount: parseInt(values[2].value) || 0,
    bounceRate: (parseFloat(values[3].value) || 0) * 100, // GA4は0〜1の割合で返すため%に変換
    avgSessionDuration: parseFloat(values[4].value) || 0,
    newUsers: newUsers,
    returningUsers: Math.max(0, activeUsers - newUsers)
  };
}

// ===== VPS送信 =====

/**
 * レポートデータをVPSのAPIに送信
 */
function pushToVPS(propertyId, report) {
  var props = PropertiesService.getScriptProperties();
  var apiUrl = props.getProperty('VPS_API_URL');
  var apiKey = props.getProperty('VPS_API_KEY');

  var payload = {
    propertyId: propertyId,
    weekStart: report.weekStart,
    weekEnd: report.weekEnd,
    sessions: report.sessions,
    pageviews: report.pageviews,
    usersCount: report.usersCount,
    bounceRate: report.bounceRate,
    avgSessionDuration: report.avgSessionDuration,
    prevSessions: report.prevSessions,
    prevPageviews: report.prevPageviews,
    prevUsersCount: report.prevUsersCount,
    prevBounceRate: report.prevBounceRate,
    prevAvgSessionDuration: report.prevAvgSessionDuration,
    newUsers: report.newUsers,
    returningUsers: report.returningUsers,
    prevNewUsers: report.prevNewUsers,
    prevReturningUsers: report.prevReturningUsers,
    topPages: report.topPages,
    topKeywords: report.topKeywords,
    trafficSources: report.trafficSources,
    prevTrafficSources: report.prevTrafficSources,
    trackedPages: report.trackedPages,
    funnelData: report.funnelData
  };

  var options = {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'X-API-Key': apiKey
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  var response = UrlFetchApp.fetch(apiUrl, options);
  var code = response.getResponseCode();

  if (code !== 200) {
    throw new Error('VPS API error: ' + code + ' - ' + response.getContentText());
  }
}

// ===== 人気ページ取得 =====

/**
 * GA4から人気ページTOP20を取得（前週PV・記事URLも付与）
 */
function getTopPages(propertyId, startDate, endDate, prevStartDate, prevEndDate, siteUrl) {
  try {
    var request = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [
        { name: 'pageTitle' },
        { name: 'pagePath' }
      ],
      metrics: [
        { name: 'screenPageViews' }
      ],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
      limit: 20
    }, 'properties/' + propertyId);

    if (!request.rows || request.rows.length === 0) return [];

    var pages = request.rows.map(function(row) {
      var path = row.dimensionValues[1].value;
      return {
        title: row.dimensionValues[0].value,
        path: path,
        url: buildPageUrl(siteUrl, path),
        views: parseInt(row.metricValues[0].value) || 0,
        prevViews: 0,
        trend: []
      };
    });

    // 前週の同ページPVを取得してマッチング
    if (prevStartDate && prevEndDate) {
      try {
        var paths = pages.map(function(p) { return p.path; });
        var prevReport = AnalyticsData.Properties.runReport({
          dateRanges: [{ startDate: prevStartDate, endDate: prevEndDate }],
          dimensions: [{ name: 'pagePath' }],
          metrics: [{ name: 'screenPageViews' }],
          dimensionFilter: {
            filter: {
              fieldName: 'pagePath',
              inListFilter: { values: paths }
            }
          },
          limit: 100
        }, 'properties/' + propertyId);

        var prevMap = {};
        if (prevReport.rows) {
          prevReport.rows.forEach(function(row) {
            prevMap[row.dimensionValues[0].value] = parseInt(row.metricValues[0].value) || 0;
          });
        }
        pages.forEach(function(p) {
          p.prevViews = prevMap[p.path] || 0;
        });
      } catch (e) {
        Logger.log('getTopPages prev error: ' + e.message);
      }
    }

    return pages;
  } catch (e) {
    Logger.log('getTopPages error: ' + e.message);
    return [];
  }
}

/**
 * サイトURLとページパスから記事の完全URLを生成
 */
function buildPageUrl(siteUrl, path) {
  if (!siteUrl) return '';
  var base = String(siteUrl).replace(/\/+$/, '');
  if (!path) return base;
  var p = String(path);
  if (p.charAt(0) !== '/') p = '/' + p;
  return base + p;
}

/**
 * 指定パス群の週次PV推移を取得（過去8週分）
 * 返り値: { '/path': { 'YYYY-MM-DD(週の月曜)': PV, ... }, ... }
 */
function getPageTrends(propertyId, paths, startDate, endDate) {
  if (!paths || paths.length === 0) return {};
  try {
    var report = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'pagePath' }, { name: 'date' }],
      metrics: [{ name: 'screenPageViews' }],
      dimensionFilter: {
        filter: { fieldName: 'pagePath', inListFilter: { values: paths } }
      },
      limit: 10000
    }, 'properties/' + propertyId);

    var map = {};
    if (report.rows) {
      report.rows.forEach(function(row) {
        var path = row.dimensionValues[0].value;
        var dateStr = row.dimensionValues[1].value; // YYYYMMDD
        var v = parseInt(row.metricValues[0].value) || 0;
        var weekKey = mondayOfDateStr(dateStr);
        if (!map[path]) map[path] = {};
        map[path][weekKey] = (map[path][weekKey] || 0) + v;
      });
    }
    return map;
  } catch (e) {
    Logger.log('getPageTrends error: ' + e.message);
    return {};
  }
}

/**
 * YYYYMMDD文字列 → その週の月曜日(YYYY-MM-DD)
 */
function mondayOfDateStr(yyyymmdd) {
  var y = parseInt(yyyymmdd.substring(0, 4), 10);
  var m = parseInt(yyyymmdd.substring(4, 6), 10) - 1;
  var d = parseInt(yyyymmdd.substring(6, 8), 10);
  var dt = new Date(y, m, d);
  var dow = dt.getDay();
  dt.setDate(dt.getDate() - (dow === 0 ? 6 : dow - 1));
  return formatDate(dt);
}

// ===== 登録ページ計測 =====

/**
 * VPSから登録ページ一覧を取得
 * 返り値: [{ path, label }, ...]
 */
function getTrackedPathsFromVPS(propertyId) {
  try {
    var props = PropertiesService.getScriptProperties();
    var apiUrl = props.getProperty('VPS_API_URL'); // .../api/reports/push
    var apiKey = props.getProperty('VPS_API_KEY');
    // push用URLからベースを組み立て
    var base = apiUrl.replace(/\/api\/reports\/push\/?$/, '');
    var url = base + '/api/tracked-pages/gas?propertyId=' + encodeURIComponent(propertyId);

    var response = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { 'X-API-Key': apiKey },
      muteHttpExceptions: true
    });

    if (response.getResponseCode() !== 200) return [];
    var json = JSON.parse(response.getContentText());
    return json.pages || [];
  } catch (e) {
    Logger.log('getTrackedPathsFromVPS error: ' + e.message);
    return [];
  }
}

/**
 * 指定パス群の詳細指標を取得
 * 返り値: { '/path': { views, bounceRate(%), avgEngagementTime(秒), scrollRate(%) }, ... }
 */
function getTrackedPageMetrics(propertyId, paths, startDate, endDate) {
  var result = {};
  if (!paths || paths.length === 0) return result;

  try {
    // 主要指標
    var report = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [
        { name: 'screenPageViews' },
        { name: 'bounceRate' },
        { name: 'userEngagementDuration' },
        { name: 'activeUsers' }
      ],
      dimensionFilter: {
        filter: { fieldName: 'pagePath', inListFilter: { values: paths } }
      },
      limit: 100
    }, 'properties/' + propertyId);

    if (report.rows) {
      report.rows.forEach(function(row) {
        var path = row.dimensionValues[0].value;
        var v = row.metricValues;
        var views = parseInt(v[0].value) || 0;
        var bounce = (parseFloat(v[1].value) || 0) * 100;
        var engDur = parseFloat(v[2].value) || 0;
        var activeUsers = parseInt(v[3].value) || 0;
        result[path] = {
          views: views,
          bounceRate: bounce,
          avgEngagementTime: activeUsers > 0 ? engDur / activeUsers : 0,
          scrollRate: 0
        };
      });
    }

    // スクロール率（scrollイベント数 ÷ PV）
    try {
      var scrollReport = AnalyticsData.Properties.runReport({
        dateRanges: [{ startDate: startDate, endDate: endDate }],
        dimensions: [{ name: 'pagePath' }],
        metrics: [{ name: 'eventCount' }],
        dimensionFilter: {
          andGroup: {
            expressions: [
              { filter: { fieldName: 'pagePath', inListFilter: { values: paths } } },
              { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'scroll' } } }
            ]
          }
        },
        limit: 100
      }, 'properties/' + propertyId);

      if (scrollReport.rows) {
        scrollReport.rows.forEach(function(row) {
          var path = row.dimensionValues[0].value;
          var scrolls = parseInt(row.metricValues[0].value) || 0;
          if (result[path] && result[path].views > 0) {
            result[path].scrollRate = Math.min(100, (scrolls / result[path].views) * 100);
          }
        });
      }
    } catch (e2) {
      Logger.log('scroll metric error: ' + e2.message);
    }

    return result;
  } catch (e) {
    Logger.log('getTrackedPageMetrics error: ' + e.message);
    return result;
  }
}

// ===== ゴールデン経路（ファネル）計測 =====

/**
 * VPSからファネル段階を取得
 * 返り値: [{ label, step_type, step_value }, ...]
 */
function getFunnelFromVPS(propertyId) {
  try {
    var props = PropertiesService.getScriptProperties();
    var apiUrl = props.getProperty('VPS_API_URL');
    var apiKey = props.getProperty('VPS_API_KEY');
    var base = apiUrl.replace(/\/api\/reports\/push\/?$/, '');
    var url = base + '/api/funnel/gas?propertyId=' + encodeURIComponent(propertyId);
    var response = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { 'X-API-Key': apiKey },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) return [];
    var json = JSON.parse(response.getContentText());
    return json.steps || [];
  } catch (e) {
    Logger.log('getFunnelFromVPS error: ' + e.message);
    return [];
  }
}

/**
 * 各段階の到達ユーザー数を取得（段階の順に配列で返す）
 */
function getFunnelMetrics(propertyId, steps, startDate, endDate) {
  var counts = steps.map(function () { return 0; });
  if (!steps || steps.length === 0) return counts;

  try {
    var paths = [];
    var events = [];
    steps.forEach(function (s) {
      if (s.step_type === 'event') events.push(s.step_value);
      else paths.push(s.step_value);
    });

    var pageMap = {};
    if (paths.length > 0) {
      var pr = AnalyticsData.Properties.runReport({
        dateRanges: [{ startDate: startDate, endDate: endDate }],
        dimensions: [{ name: 'pagePath' }],
        metrics: [{ name: 'activeUsers' }],
        dimensionFilter: { filter: { fieldName: 'pagePath', inListFilter: { values: paths } } },
        limit: 200
      }, 'properties/' + propertyId);
      if (pr.rows) pr.rows.forEach(function (row) {
        pageMap[row.dimensionValues[0].value] = parseInt(row.metricValues[0].value) || 0;
      });
    }

    var eventMap = {};
    if (events.length > 0) {
      var er = AnalyticsData.Properties.runReport({
        dateRanges: [{ startDate: startDate, endDate: endDate }],
        dimensions: [{ name: 'eventName' }],
        metrics: [{ name: 'activeUsers' }],
        dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: events } } },
        limit: 200
      }, 'properties/' + propertyId);
      if (er.rows) er.rows.forEach(function (row) {
        eventMap[row.dimensionValues[0].value] = parseInt(row.metricValues[0].value) || 0;
      });
    }

    return steps.map(function (s) {
      return s.step_type === 'event' ? (eventMap[s.step_value] || 0) : (pageMap[s.step_value] || 0);
    });
  } catch (e) {
    Logger.log('getFunnelMetrics error: ' + e.message);
    return counts;
  }
}

// ===== 人気キーワード取得（Search Console） =====

/**
 * Google Search Consoleから人気キーワードTOP10を取得
 * サイトURLが設定されていない場合はスキップ
 * ※ Search Console APIサービスの追加が必要
 */
function getTopKeywords(siteUrl, startDate, endDate) {
  if (!siteUrl) return [];

  try {
    var response = SearchConsole.Searchanalytics.query({
      startDate: startDate,
      endDate: endDate,
      dimensions: ['query'],
      rowLimit: 10,
      type: 'web'
    }, siteUrl);

    if (!response.rows || response.rows.length === 0) return [];

    return response.rows.map(function(row) {
      return {
        keyword: row.keys[0],
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: Math.round(row.ctr * 1000) / 10,
        position: Math.round(row.position * 10) / 10
      };
    });
  } catch (e) {
    Logger.log('getTopKeywords error: ' + e.message);
    return [];
  }
}

// ===== 流入元別セッション取得 =====

/**
 * GA4からチャネル別セッション数を取得
 * 直接流入・自然検索・AI検索・SNS流入・その他 に分類
 */
function getTrafficSources(propertyId, startDate, endDate) {
  try {
    // チャネルグループ別セッション
    var channelReport = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'sessionDefaultChannelGroup' }],
      metrics: [{ name: 'sessions' }]
    }, 'properties/' + propertyId);

    var channels = { direct: 0, organic_search: 0, social: 0, other: 0 };
    if (channelReport.rows) {
      channelReport.rows.forEach(function(row) {
        var group = row.dimensionValues[0].value.toLowerCase();
        var sessions = parseInt(row.metricValues[0].value) || 0;
        if (group === 'direct') {
          channels.direct += sessions;
        } else if (group === 'organic search') {
          channels.organic_search += sessions;
        } else if (group === 'organic social' || group === 'paid social') {
          channels.social += sessions;
        } else {
          channels.other += sessions;
        }
      });
    }

    // AI検索ソースの識別
    var aiSources = ['chatgpt.com', 'perplexity', 'you.com', 'claude.ai', 'copilot',
                     'gemini.google', 'bard', 'phind', 'poe.com', 'ai-overview'];
    var aiReport = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'sessionSource' }],
      metrics: [{ name: 'sessions' }]
    }, 'properties/' + propertyId);

    var aiSessions = 0;
    if (aiReport.rows) {
      aiReport.rows.forEach(function(row) {
        var source = (row.dimensionValues[0].value || '').toLowerCase();
        for (var i = 0; i < aiSources.length; i++) {
          if (source.indexOf(aiSources[i]) !== -1) {
            aiSessions += parseInt(row.metricValues[0].value) || 0;
            break;
          }
        }
      });
    }

    // AI検索分を自然検索から差し引く
    channels.organic_search = Math.max(0, channels.organic_search - aiSessions);

    return {
      direct: channels.direct,
      organic_search: channels.organic_search,
      ai_search: aiSessions,
      social: channels.social,
      other: channels.other
    };
  } catch (e) {
    Logger.log('getTrafficSources error: ' + e.message);
    return { direct: 0, organic_search: 0, ai_search: 0, social: 0, other: 0 };
  }
}

// ===== SEOページ分析 =====

var AI_SOURCE_PATTERNS = ['chatgpt.com', 'perplexity', 'you.com', 'claude.ai', 'copilot',
                          'gemini.google', 'bard', 'phind', 'poe.com', 'ai-overview'];

function isAiSource(source) {
  var s = String(source || '').toLowerCase();
  for (var i = 0; i < AI_SOURCE_PATTERNS.length; i++) {
    if (s.indexOf(AI_SOURCE_PATTERNS[i]) !== -1) return true;
  }
  return false;
}

/**
 * 上位ページのSEO分析データを集めてVPSへ送信（クロール・採点はVPS側で実行）
 */
function runSeoAnalysis(customer, weekStart, weekEnd, opts) {
  var propertyId = customer.propertyId;

  // ページ分類ルール（VPSで登録）。サービス（CV直結）に分類したパスは流入が少なくても必ず対象に含める
  var groups = getSeoGroupsFromVPS(propertyId);
  var servicePatterns = groups
    .filter(function (g) { return g.group === 'service'; })
    .map(function (g) { return g.pattern; });

  var pages = getTopLandingPages(propertyId, weekStart, weekEnd, 50);
  var have = {};
  pages.forEach(function (p) { have[normalizeScPath(p.path)] = true; });

  var extraLimit = 60;
  function addPage(path, organicSessions) {
    var key = normalizeScPath(path);
    if (have[key] || extraLimit <= 0) return;
    have[key] = true;
    pages.push({ path: key, organicSessions: organicSessions || 0 });
    extraLimit--;
  }

  // トップページは常にサービス扱いなので必ず分析
  addPage('/', 0);

  if (servicePatterns.length > 0) {
    // GA4 に自然検索の着地があるサービス配下ページ
    getLandingPagesByPrefix(propertyId, weekStart, weekEnd, servicePatterns).forEach(function (p) {
      addPage(p.path, p.organicSessions);
    });
    // 登録したパスそのもの（カテゴリトップ・サービスページ）は流入ゼロでも必ず分析
    servicePatterns.forEach(function (p) { addPage(p, 0); });
  }

  if (pages.length === 0) {
    Logger.log('SEO: 自然検索の流入ページがありません (' + customer.companyName + ')');
    return;
  }
  var aiMap = getAiSessionsByLanding(propertyId, weekStart, weekEnd);
  var scMap = getSearchConsoleByPage(customer.siteUrl || '', weekStart, weekEnd);

  // Search Console に表示はあるが GA4 の自然流入がゼロのサービスページも追加
  if (servicePatterns.length > 0) {
    Object.keys(scMap)
      .filter(function (key) { return matchesAnyPattern(key, servicePatterns); })
      .sort(function (a, b) { return (scMap[b].totalImp || 0) - (scMap[a].totalImp || 0); })
      .forEach(function (key) { addPage(key, 0); });
    Logger.log('SEO: サービスページ ' + pages.filter(function (p) { return matchesAnyPattern(p.path, servicePatterns); }).length + '件を対象に含めました');
  }

  var payload = {
    propertyId: propertyId,
    weekStart: weekStart,
    weekEnd: weekEnd,
    pages: pages.map(function (p) {
      return {
        path: p.path,
        url: buildPageUrl(customer.siteUrl || '', p.path),
        organicSessions: p.organicSessions,
        aiSessions: aiMap[p.path] || 0,
        sc: scMap[normalizeScPath(p.path)] || null
      };
    })
  };
  // 取り直し: ページ内容（タイトル等）は取り直した日の時点になるため、VPS側で変更検出から外す
  if (opts && opts.backfill) payload.backfill = true;
  pushSeoToVPS(payload);
}

/**
 * VPSからページ分類ルール（サービス/集客）を取得
 * 返り値: [{ group: 'service'|'content', pattern: '/coating/' }, ...]
 */
function getSeoGroupsFromVPS(propertyId) {
  try {
    var props = PropertiesService.getScriptProperties();
    var apiUrl = props.getProperty('VPS_API_URL');
    var apiKey = props.getProperty('VPS_API_KEY');
    var url = apiUrl.replace(/\/api\/reports\/push\/?$/, '') + '/api/seo/groups/gas?propertyId=' + encodeURIComponent(propertyId);
    var res = UrlFetchApp.fetch(url, { headers: { 'X-API-Key': apiKey }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) {
      Logger.log('getSeoGroupsFromVPS: HTTP ' + res.getResponseCode());
      return [];
    }
    return JSON.parse(res.getContentText()).groups || [];
  } catch (e) {
    Logger.log('getSeoGroupsFromVPS error: ' + e.message);
    return [];
  }
}

/** パスがいずれかのパターン（そのページ自身または配下）に一致するか。VPS側 seo-groups.ts と同じ判定 */
function matchesAnyPattern(path, patterns) {
  var n = normalizeScPath(path);
  for (var i = 0; i < patterns.length; i++) {
    var q = normalizeScPath(patterns[i]);
    if (q === '/') { if (n === '/') return true; continue; }
    if (n === q || n.indexOf(q + '/') === 0) return true;
  }
  return false;
}

/**
 * 指定パターン配下のランディングページ（自然検索）をすべて取得
 * GA4 の landingPage は末尾スラッシュの有無が揺れるため EXACT と BEGINS_WITH の両方で拾う
 */
function getLandingPagesByPrefix(propertyId, startDate, endDate, patterns) {
  var exprs = [];
  patterns.forEach(function (p) {
    var q = normalizeScPath(p);
    exprs.push({ filter: { fieldName: 'landingPage', stringFilter: { matchType: 'EXACT', value: q } } });
    if (q !== '/') {
      exprs.push({ filter: { fieldName: 'landingPage', stringFilter: { matchType: 'EXACT', value: q + '/' } } });
      exprs.push({ filter: { fieldName: 'landingPage', stringFilter: { matchType: 'BEGINS_WITH', value: q + '/' } } });
    }
  });
  if (exprs.length === 0) return [];

  try {
    var report = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'landingPage' }],
      metrics: [{ name: 'sessions' }],
      dimensionFilter: {
        andGroup: {
          expressions: [
            { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } },
            { orGroup: { expressions: exprs } }
          ]
        }
      },
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: 100
    }, 'properties/' + propertyId);

    if (!report.rows) return [];
    var out = [];
    report.rows.forEach(function (row) {
      var path = row.dimensionValues[0].value;
      if (!path || path === '(not set)') return;
      out.push({ path: path, organicSessions: parseInt(row.metricValues[0].value) || 0 });
    });
    return out;
  } catch (e) {
    Logger.log('getLandingPagesByPrefix error: ' + e.message);
    return [];
  }
}

/**
 * 自然検索の流入が多いランディングページ TOP N
 */
function getTopLandingPages(propertyId, startDate, endDate, limit) {
  try {
    var report = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'landingPage' }],
      metrics: [{ name: 'sessions' }],
      dimensionFilter: {
        filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } }
      },
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: limit || 50
    }, 'properties/' + propertyId);

    if (!report.rows) return [];
    var out = [];
    report.rows.forEach(function (row) {
      var path = row.dimensionValues[0].value;
      if (!path || path === '(not set)') return;
      out.push({ path: path, organicSessions: parseInt(row.metricValues[0].value) || 0 });
    });
    return out;
  } catch (e) {
    Logger.log('getTopLandingPages error: ' + e.message);
    return [];
  }
}

/**
 * ランディングページ別のAI検索セッション数
 */
function getAiSessionsByLanding(propertyId, startDate, endDate) {
  var map = {};
  try {
    var report = AnalyticsData.Properties.runReport({
      dateRanges: [{ startDate: startDate, endDate: endDate }],
      dimensions: [{ name: 'landingPage' }, { name: 'sessionSource' }],
      metrics: [{ name: 'sessions' }],
      limit: 10000
    }, 'properties/' + propertyId);
    if (!report.rows) return map;
    report.rows.forEach(function (row) {
      if (!isAiSource(row.dimensionValues[1].value)) return;
      var path = row.dimensionValues[0].value;
      map[path] = (map[path] || 0) + (parseInt(row.metricValues[0].value) || 0);
    });
  } catch (e) {
    Logger.log('getAiSessionsByLanding error: ' + e.message);
  }
  return map;
}

/**
 * Search Console: ページ×クエリを取得し、ページごとに集計
 * ※ appsscript.json の oauthScopes に webmasters.readonly が必要
 * ※ GAS実行アカウントが各サイトのSearch Consoleに閲覧権限を持っていること
 * 返り値: { '/path': { queries:[...], totalQueries, totalImp, totalClicks, avgPos, missed:[...] } }
 */
// GA4の landingPage は末尾スラッシュ無し（/column/123）、Search Console は正規URL（/column/123/）で返るため、
// 突き合わせ用に「クエリ・フラグメント除去＋末尾スラッシュ除去」で正規化する
function normalizeScPath(p) {
  var s = String(p || '').replace(/[?#].*$/, '');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s || '/';
}

// 実行アカウントが閲覧できる Search Console プロパティ一覧（1実行につき1回だけ取得）
var SC_SITES_CACHE = null;
function listSearchConsoleSites(token) {
  if (SC_SITES_CACHE) return SC_SITES_CACHE;
  SC_SITES_CACHE = [];
  try {
    var res = UrlFetchApp.fetch('https://www.googleapis.com/webmasters/v3/sites', {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    if (code === 200) {
      SC_SITES_CACHE = (JSON.parse(res.getContentText()).siteEntry || [])
        .filter(function (s) { return s.permissionLevel !== 'siteUnverifiedUser'; })
        .map(function (s) { return s.siteUrl; });
    } else {
      Logger.log('SearchConsole sites.list: HTTP ' + code + ' ' + res.getContentText().slice(0, 200));
    }
  } catch (e) {
    Logger.log('SearchConsole sites.list error: ' + e.message);
  }
  return SC_SITES_CACHE;
}

// サイトURLに対応する Search Console プロパティ候補（権限のあるものを優先、www有無やドメインプロパティも考慮）
function searchConsoleCandidates(siteUrl, sites) {
  var host = String(siteUrl).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  var bareHost = host.replace(/^www\./, '');
  var base = String(siteUrl).replace(/\/+$/, '') + '/';

  function hostOf(s) {
    if (s.indexOf('sc-domain:') === 0) return s.slice(10);
    return s.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  }
  function rank(s) {
    if (s === base) return 0;                         // URLプレフィックス完全一致
    if (s.indexOf('sc-domain:') === 0) return 1;      // ドメインプロパティ
    if (hostOf(s) === host) return 2;                 // 同ホスト（http/https違い）
    return 3;                                         // www有無違い
  }

  var matched = sites.filter(function (s) { return hostOf(s).replace(/^www\./, '') === bareHost; });
  matched.sort(function (a, b) { return rank(a) - rank(b); });

  // 一覧が取れなかった場合の保険（従来通りの推測）
  [base, 'sc-domain:' + bareHost, 'sc-domain:' + host].forEach(function (c) {
    if (matched.indexOf(c) < 0) matched.push(c);
  });
  return matched;
}

function getSearchConsoleByPage(siteUrl, startDate, endDate) {
  var result = {};
  if (!siteUrl) return result;

  var token = ScriptApp.getOAuthToken();
  var host = String(siteUrl).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  var candidates = searchConsoleCandidates(siteUrl, listSearchConsoleSites(token));

  var rows = null;
  for (var c = 0; c < candidates.length && !rows; c++) {
    try {
      var res = UrlFetchApp.fetch(
        'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(candidates[c]) + '/searchAnalytics/query',
        {
          method: 'post',
          contentType: 'application/json',
          headers: { Authorization: 'Bearer ' + token },
          payload: JSON.stringify({ startDate: startDate, endDate: endDate, dimensions: ['page', 'query'], rowLimit: 5000 }),
          muteHttpExceptions: true
        }
      );
      var code = res.getResponseCode();
      if (code === 200) {
        var got = JSON.parse(res.getContentText()).rows || [];
        if (got.length > 0) {
          rows = got;
          Logger.log('SearchConsole 使用プロパティ: ' + candidates[c] + ' (' + got.length + '行)');
        } else {
          Logger.log('SearchConsole ' + candidates[c] + ': データ0件（次の候補へ）');
        }
      } else {
        Logger.log('SearchConsole ' + candidates[c] + ': HTTP ' + code + ' ' + res.getContentText().slice(0, 200));
      }
    } catch (e) {
      Logger.log('SearchConsole error: ' + e.message);
    }
  }
  if (!rows) {
    Logger.log('SearchConsole: ' + host + ' のデータを取得できませんでした（このアカウントで閲覧できるプロパティ: ' + listSearchConsoleSites(token).join(', ') + '）');
    return result;
  }

  // ページごとに集計
  var byPage = {};
  rows.forEach(function (r) {
    var pageUrl = r.keys[0];
    var path = normalizeScPath(String(pageUrl).replace(/^https?:\/\/[^\/]+/, ''));
    if (!byPage[path]) byPage[path] = [];
    byPage[path].push({
      q: r.keys[1],
      clicks: r.clicks || 0,
      imp: r.impressions || 0,
      ctr: Math.round((r.ctr || 0) * 1000) / 10,
      pos: Math.round((r.position || 0) * 10) / 10
    });
  });

  Object.keys(byPage).forEach(function (path) {
    var qs = byPage[path].sort(function (a, b) { return b.imp - a.imp; });
    var totalImp = 0, totalClicks = 0, posWeighted = 0;
    qs.forEach(function (q) { totalImp += q.imp; totalClicks += q.clicks; posWeighted += q.pos * q.imp; });
    var missed = qs.filter(function (q) { return q.imp >= 10 && q.pos >= 4 && q.pos <= 20 && q.ctr < 2; }).slice(0, 8);
    result[path] = {
      queries: qs.slice(0, 10),
      totalQueries: qs.length,
      totalImp: totalImp,
      totalClicks: totalClicks,
      avgPos: totalImp > 0 ? Math.round((posWeighted / totalImp) * 10) / 10 : 0,
      missed: missed
    };
  });
  return result;
}

function pushSeoToVPS(payload) {
  var props = PropertiesService.getScriptProperties();
  var apiUrl = props.getProperty('VPS_API_URL');
  var apiKey = props.getProperty('VPS_API_KEY');
  var url = apiUrl.replace(/\/api\/reports\/push\/?$/, '') + '/api/seo/push';

  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-API-Key': apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error('SEO push error: ' + code + ' - ' + response.getContentText());
  }
  Logger.log('SEO push OK: ' + payload.pages.length + ' pages');
}

/**
 * テスト用: 1社だけSEO分析を実行（先週分）
 */
function testSeoSingleCustomer() {
  var customers = getCustomersFromSheet();
  if (customers.length === 0) { Logger.log('顧客データがありません'); return; }
  var customer = customers[0];

  var today = new Date();
  var dow = today.getDay();
  var thisMonday = new Date(today);
  thisMonday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
  var lastMonday = new Date(thisMonday); lastMonday.setDate(thisMonday.getDate() - 7);
  var lastSunday = new Date(thisMonday); lastSunday.setDate(thisMonday.getDate() - 1);

  Logger.log('SEOテスト対象: ' + customer.companyName + ' ' + formatDate(lastMonday) + '〜' + formatDate(lastSunday));
  runSeoAnalysis(customer, formatDate(lastMonday), formatDate(lastSunday));
  Logger.log('送信完了。VPS側でクロール・採点中（1〜2分後に画面を再読み込み）');
}

/**
 * 手動用: 全顧客（有効のみ）のSEO分析を実行（先週分）
 * 週次トリガーを待たずに全社分を取得したいときに使う
 */
function testSeoAllCustomers() {
  var customers = getCustomersFromSheet();
  var today = new Date();
  var dow = today.getDay();
  var thisMonday = new Date(today);
  thisMonday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
  var lastMonday = new Date(thisMonday); lastMonday.setDate(thisMonday.getDate() - 7);
  var lastSunday = new Date(thisMonday); lastSunday.setDate(thisMonday.getDate() - 1);
  var start = formatDate(lastMonday), end = formatDate(lastSunday);

  customers.forEach(function (customer) {
    if (customer.status !== '有効') return;
    try {
      runSeoAnalysis(customer, start, end);
      Logger.log('SEO OK: ' + customer.companyName);
    } catch (e) {
      Logger.log('SEO NG: ' + customer.companyName + ' - ' + e.message);
    }
  });
  Logger.log('全社送信完了。VPS側でクロール・採点中（数分後に画面を再読み込み）');
}

// ===== 復旧用: 欠けた週の取り直し =====
//
// 2026-11-03 の VPS の OS 更新で Node.js が 20→22 に上がり、VPS がデータを受け取れなくなった。
// そのため 2026-11-02〜11-29 の4週分（週次レポート・SEO分析）が全顧客で欠けている。
// backfillMissedWeeks() を一度実行すると、古い週から順に全顧客分を取り直す。
// GAS の実行時間上限（6分）に掛からないよう約4分半で区切り、1分後に自分自身を再実行する
// トリガーを作って続きを処理する。全部終わるとそのトリガーは自動で消える。
// 進捗はスクリプトプロパティ BACKFILL_DONE に保存（やり直すときは resetBackfill()）。

var BACKFILL_WEEKS = ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23'];
var BACKFILL_KEY = 'BACKFILL_DONE';
var BACKFILL_TIME_LIMIT_MS = 270 * 1000;

function backfillMissedWeeks() {
  var started = Date.now();
  var props = PropertiesService.getScriptProperties();
  var done = JSON.parse(props.getProperty(BACKFILL_KEY) || '{}');
  var customers = getCustomersFromSheet().filter(function (c) { return c.status === '有効'; });

  var tasks = [];
  BACKFILL_WEEKS.forEach(function (weekStart) {
    customers.forEach(function (c) {
      var key = weekStart + '|' + c.propertyId;
      if (!done[key]) tasks.push({ weekStart: weekStart, customer: c, key: key });
    });
  });

  var processed = 0;
  for (var i = 0; i < tasks.length; i++) {
    if (Date.now() - started > BACKFILL_TIME_LIMIT_MS) break;
    var t = tasks[i];
    var c = t.customer;
    try {
      // 対象週の翌週の月曜（正午）を「今日」とみなす → 直前の月〜日 = 対象週
      var ref = new Date(t.weekStart + 'T12:00:00+09:00');
      ref.setDate(ref.getDate() + 7);
      var report = fetchGA4Data(c.propertyId, c, ref);
      if (report.weekStart !== t.weekStart) {
        throw new Error('対象週の計算がずれています（期待 ' + t.weekStart + ' / 実際 ' + report.weekStart + '）');
      }
      pushToVPS(c.propertyId, report);
      try {
        runSeoAnalysis(c, report.weekStart, report.weekEnd, { backfill: true });
      } catch (se) {
        logResult(c.companyName, '復旧SEO失敗 ' + t.weekStart, se.message);
      }
      logResult(c.companyName, '復旧成功 ' + t.weekStart, '');
      done[t.key] = 'ok';
    } catch (e) {
      // VPS 自体がデータを受け取れない（反映前など）ときは、失敗として記録せずにここで止める
      if (/^VPS API error: 5\d\d/.test(e.message)) {
        Logger.log('VPS がデータを受け取れません（' + e.message.slice(0, 80) + '）。サーバーの反映後にもう一度実行してください。');
        scheduleBackfillContinuation_(false);
        return;
      }
      // 失敗した組み合わせは何度も繰り返さない（実行ログに残すので、原因を直してから resetBackfill → 再実行）
      logResult(c.companyName, '復旧失敗 ' + t.weekStart, e.message);
      Logger.log('復旧失敗 ' + t.weekStart + ' ' + c.companyName + ': ' + e.message);
      done[t.key] = 'error';
    }
    props.setProperty(BACKFILL_KEY, JSON.stringify(done));
    processed++;
  }

  var remaining = tasks.length - processed;
  scheduleBackfillContinuation_(remaining > 0);
  var errors = Object.keys(done).filter(function (k) { return done[k] === 'error'; }).length;
  Logger.log('復旧: 今回 ' + processed + '件 / 残り ' + remaining + '件 / 失敗 累計' + errors + '件' +
    (remaining > 0 ? '（1分後に自動で続きを実行します）' : '（すべて完了）'));
}

function scheduleBackfillContinuation_(needMore) {
  ScriptApp.getProjectTriggers().forEach(function (tr) {
    if (tr.getHandlerFunction() === 'backfillMissedWeeks') ScriptApp.deleteTrigger(tr);
  });
  if (needMore) {
    ScriptApp.newTrigger('backfillMissedWeeks').timeBased().after(60 * 1000).create();
  }
}

/** 復旧の進捗を消して最初からやり直せるようにする（自動継続のトリガーも消す） */
function resetBackfill() {
  PropertiesService.getScriptProperties().deleteProperty(BACKFILL_KEY);
  scheduleBackfillContinuation_(false);
  Logger.log('復旧の進捗をリセットしました');
}

// ===== ユーティリティ =====

function formatDate(date) {
  var y = date.getFullYear();
  var m = ('0' + (date.getMonth() + 1)).slice(-2);
  var d = ('0' + date.getDate()).slice(-2);
  return y + '-' + m + '-' + d;
}

/**
 * 実行結果をログシートに記録
 */
function logResult(companyName, status, errorMessage) {
  var props = PropertiesService.getScriptProperties();
  var ssId = props.getProperty('SPREADSHEET_ID');
  var ss = SpreadsheetApp.openById(ssId);
  var logSheet = ss.getSheetByName('実行ログ');

  if (!logSheet) {
    logSheet = ss.insertSheet('実行ログ');
    logSheet.appendRow(['実行日時', '会社名', '結果', 'エラー内容']);
  }

  logSheet.appendRow([new Date(), companyName, status, errorMessage]);
}

/**
 * テスト用: 1社だけ手動実行
 */
function testSingleCustomer() {
  var customers = getCustomersFromSheet();
  if (customers.length === 0) {
    Logger.log('顧客データがありません');
    return;
  }

  var customer = customers[0];
  Logger.log('テスト対象: ' + customer.companyName);

  var report = fetchGA4Data(customer.propertyId, customer);
  Logger.log('取得データ: ' + JSON.stringify(report));

  pushToVPS(customer.propertyId, report);
  Logger.log('VPS送信完了');
}

// ===== Webアプリ（スプレッドシート自動追加） =====

/**
 * VPSからの顧客追加リクエストを受け取り、スプレッドシートに追加
 * デプロイ → ウェブアプリとしてデプロイ で有効化
 */
function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);

    if (data.action === 'addCustomer') {
      var props = PropertiesService.getScriptProperties();
      var ssId = props.getProperty('SPREADSHEET_ID');
      var ss = SpreadsheetApp.openById(ssId);
      var sheet = ss.getSheetByName('顧客一覧');

      if (!sheet) {
        return ContentService.createTextOutput(JSON.stringify({ error: 'シートが見つかりません' }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      // 重複チェック（GA4プロパティIDで）
      var existingData = sheet.getDataRange().getValues();
      for (var i = 1; i < existingData.length; i++) {
        if (String(existingData[i][2]) === String(data.ga4PropertyId)) {
          return ContentService.createTextOutput(JSON.stringify({ success: true, message: '既に存在します' }))
            .setMimeType(ContentService.MimeType.JSON);
        }
      }

      sheet.appendRow([data.companyName, data.loginId, data.ga4PropertyId, '有効']);

      return ContentService.createTextOutput(JSON.stringify({ success: true }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ error: '不明なアクション' }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
