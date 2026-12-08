// 유입 퍼널: 광고·채널마다 「광고 집계 → 거치는 곳 → 홈페이지 도착 → 접수」를 한 줄로 잇는다.
// 새로 쌓는 데이터는 없다. 이미 있는 D1 표를 기간으로만 읽고, 기간별 응답을 Cache API 에 둔다.
//   MetaAdsDaily(캠페인 일별) · MetaAdsAd(광고 링크) · AnalyticsPageViews(첫 유입)
//   MarketingSlugs·MarketingSlugDaily(짧은 링크 클릭) · Estimates(접수, 처음 들어온 경로)
// 새 Meta 캠페인은 광고 링크로 도착지(홈페이지·랜딩·인스타 프로필·앱 안 신청서)를 가려 자동으로 줄이 생긴다.
import { json, jsonError } from "../lib/response.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import { kstRangeToUtc } from "../lib/analytics-rollups.js";
import {
  SOURCE_CHANNELS,
  classifyTrafficSource,
  resolveRange,
} from "./analytics.js";
import { deriveUtm } from "./marketing.js";
import { lastSuccessfulSyncTag } from "./meta-ads.js";

const MAX_DAYS = 92;
const META_PAID = new Set(["meta_ad", "instagram_ad", "facebook_ad"]);

export async function getFunnelMap(request, env, ctx) {
  const range = resolveRange(new URL(request.url));
  const days =
    (Date.parse(range.endDate) - Date.parse(range.startDate)) / 86400000 + 1;
  if (!(days >= 1 && days <= MAX_DAYS)) {
    return jsonError(400, `기간은 ${MAX_DAYS}일까지 볼 수 있습니다`);
  }
  // 키에 Meta 마지막 동기화 시각을 넣어 새벽 동기화 뒤에는 새로 계산한다
  const syncTag = await lastSuccessfulSyncTag(env);
  const ns = `funnel-map/v1/${syncTag || "nosync"}/${range.startDate}/${range.endDate}`;
  const cached = await edgeCacheGet(ns);
  if (cached) return json(cached);
  const data = await buildFunnelMap(env, range, syncTag);
  // 오늘이 들어간 기간은 방문·접수가 계속 늘어서 짧게, 지난 기간은 길게 둔다
  const today = resolveRange(new URL("https://x/?range=today")).endDate;
  await edgeCachePut(ns, data, range.endDate >= today ? 300 : 3600, ctx);
  return json(data);
}

async function buildFunnelMap(env, range, syncTag) {
  const { startDate, endDate } = range;
  const { startUtc, endExclusiveUtc } = kstRangeToUtc(startDate, endDate);
  const actionSum = (type) =>
    `SUM((SELECT COALESCE(SUM(CAST(json_extract(j.value, '$.value') AS INTEGER)), 0)
          FROM json_each(CASE WHEN json_valid(ActionsJson) THEN ActionsJson ELSE '[]' END) j
          WHERE json_extract(j.value, '$.action_type') = '${type}'))`;
  const [camps, links, visits, slugs, slugClicks, leads] = await env.DB.batch([
    env.DB.prepare(
      `SELECT EntityId AS id, MAX(EntityName) AS name, MAX(Objective) AS objective,
              SUM(Impressions) AS impressions, SUM(LinkClicks) AS linkClicks,
              ${actionSum("landing_page_view")} AS landingViews,
              ${actionSum("onsite_conversion.lead_grouped")} AS formLeads
       FROM MetaAdsDaily
       WHERE Level = 'campaign' AND Date BETWEEN ? AND ?
       GROUP BY EntityId HAVING SUM(Impressions) > 0
       ORDER BY impressions DESC LIMIT 60`,
    ).bind(startDate, endDate),
    // 링크는 기간 시작 30일 전부터 오늘까지에서 찾는다(오늘 행은 새벽 동기화 전엔 없고, 지난달을 볼 때도 지금 링크로 도착지를 가른다)
    env.DB.prepare(
      `SELECT CampaignId AS id, GROUP_CONCAT(DISTINCT CreativeLinkUrl) AS links
       FROM MetaAdsAd
       WHERE Date >= date(?, '-30 days') AND CreativeLinkUrl <> ''
       GROUP BY CampaignId LIMIT 100`,
    ).bind(startDate),
    // 유입·통계와 같은 첫 유입 기준(세션 안에서 출처가 담긴 가장 이른 페이지뷰), 캠페인 꼬리표까지 나눈다
    env.DB.prepare(
      `WITH ranked AS (
         SELECT COALESCE(NULLIF(UtmSource, ''), '(none)') AS src,
                COALESCE(UtmMedium, '') AS med,
                COALESCE(Referrer, '') AS ref,
                COALESCE(UtmCampaign, '') AS camp,
                ROW_NUMBER() OVER (
                  PARTITION BY SessionId
                  ORDER BY CASE WHEN UtmSource <> '' OR Referrer <> '' THEN 0 ELSE 1 END, CreatedAt, id
                ) AS rn
         FROM AnalyticsPageViews
         WHERE DayKey BETWEEN ? AND ?
       )
       SELECT src, med, ref, camp, COUNT(*) AS visitors
       FROM ranked WHERE rn = 1
       GROUP BY src, med, ref, camp
       ORDER BY visitors DESC LIMIT 3000`,
    ).bind(startDate, endDate),
    env.DB.prepare(
      `SELECT Slug, UtmSource, UtmMedium, UtmCampaign, SourceLabel, TargetUrl
       FROM MarketingSlugs LIMIT 500`,
    ),
    env.DB.prepare(
      `SELECT Slug AS slug, SUM(Clicks) AS clicks, MAX(SourceLabel) AS label
       FROM MarketingSlugDaily
       WHERE Date BETWEEN ? AND ?
       GROUP BY Slug ORDER BY clicks DESC LIMIT 300`,
    ).bind(startDate, endDate),
    // 접수는 접수관리·유입·통계처럼 처음 들어온 경로로 센다(목록 기준과 같게 작성중 제외)
    env.DB.prepare(
      `SELECT FirstSource AS firstSource, Source AS source,
              FirstUtmCampaign AS firstCampaign, Campaign AS campaign,
              FirstReferrer AS firstReferrer, MetaCampaignId AS metaCampaignId, MetaCampaign AS metaCampaign,
              (Referral = 'Meta 광고') AS metaForm, COUNT(*) AS n
       FROM Estimates
       WHERE CrmTenantId = 'day1design' AND COALESCE(Status, '') <> '작성중'
         AND SubmittedAt >= ? AND SubmittedAt < ?
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8 LIMIT 500`,
    ).bind(startUtc, endExclusiveUtc),
  ]);

  const slugMap = Object.fromEntries(
    (slugs.results || []).map((s) => [s.Slug, s]),
  );
  const linkMap = Object.fromEntries(
    (links.results || []).map((r) => [
      String(r.id),
      String(r.links || "").split(/,(?=https?:)/i),
    ]),
  );
  const campaigns = (camps.results || []).map((c) => ({
    id: String(c.id),
    name: String(c.name || "").normalize("NFC"),
    objective: String(c.objective || ""),
    impressions: Number(c.impressions || 0),
    linkClicks: Number(c.linkClicks || 0),
    landingViews: Number(c.landingViews || 0),
    formLeads: Number(c.formLeads || 0),
    ...metaDestination(linkMap[String(c.id)] || [], slugMap),
  }));
  const tags = new Set(campaigns.map((c) => c.tag).filter(Boolean));
  const forms = new Map(campaigns.filter((c) => c.dest === "form").map((c) => [c.id, c.name]));

  const add = (obj, key, value) => {
    obj[key] = (obj[key] || 0) + Number(value || 0);
  };
  const visitsBy = {};
  for (const r of visits.results || [])
    add(visitsBy, trafficLine(r, tags), r.visitors);
  const clicksBy = {};
  for (const r of slugClicks.results || [])
    add(clicksBy, slugLine(r, slugMap[r.slug], tags), r.clicks);
  const leadsBy = {};
  for (const r of leads.results || [])
    add(leadsBy, leadLine(r, tags, forms), r.n);

  return {
    ok: true,
    range,
    metaSyncedAt: syncTag,
    campaigns,
    visits: visitsBy,
    clicks: clicksBy,
    leads: leadsBy,
    labels: SOURCE_CHANNELS,
  };
}

// 광고 링크로 도착지를 가른다. 인스타 주소 = 프로필, fb.me = 앱 안 신청서, /lp/ = 랜딩, 그 밖의 홈페이지 주소 = 홈페이지
export function metaDestination(links, slugMap = {}) {
  const urls = links.map((l) => String(l || "").trim()).filter(Boolean);
  const ig = urls.find((u) => /instagram\.com\//i.test(u));
  if (ig) {
    const handle = ig.replace(/^.*instagram\.com\//i, "").split(/[/?#]/)[0];
    return {
      dest: "profile",
      handle,
      channel: /market|mkt/i.test(handle)
        ? "instagram_mkt"
        : "instagram_official",
    };
  }
  if (urls.some((u) => /^https?:\/\/(fb|m)\.me\b/i.test(u)))
    return { dest: "form" };
  for (const link of urls) {
    let url;
    try {
      url = new URL(link);
    } catch {
      continue;
    }
    if (!/(^|\.)day1design\.co\.kr$/i.test(url.hostname)) continue;
    // 지역 랜딩(site/lp/*.html)은 utm_campaign 을 lp-<지역> 으로 싣는다
    const lp = url.pathname.match(/^\/lp\/([\w-]+)/);
    if (lp) return { dest: "landing", path: url.pathname, tag: `lp-${lp[1]}` };
    // 짧은 링크(/r/슬러그)는 슬러그의 utm_campaign(없으면 슬러그 자체)을 싣고 TargetUrl 로 보낸다
    const slug = url.pathname.match(/^\/r\/([\w-]+)/)?.[1];
    const row = slug ? slugMap[slug] : null;
    return {
      dest: "site",
      path: row ? pathOf(row.TargetUrl) : url.pathname,
      tag:
        url.searchParams.get("utm_campaign") || row?.UtmCampaign || slug || "",
    };
  }
  return urls.length
    ? { dest: "external", link: urls[0] }
    : { dest: "unknown" };
}

function pathOf(target) {
  try {
    return new URL(target).pathname;
  } catch {
    return "/";
  }
}

// 네이버는 어디서 넘어왔는지(첫 유입 주소)로 플레이스·블로그·검색을 나눈다.
// shortcut: 플레이스는 주소에 지점이 안 실려 강남·판교를 못 가른다. 지점별 짧은 링크를 플레이스 홈페이지 칸에 넣으면 그 링크로 갈린다.
export function naverLine(referrer) {
  const ref = String(referrer || "").toLowerCase();
  if (/place\.naver|map\.naver/.test(ref)) return "naver_place";
  if (/blog\.naver/.test(ref)) return "naver_blog";
  return "naver_search";
}

export function trafficLine({ src, med, ref, camp }, tags) {
  const source = src === "(none)" && ref ? ref : src;
  const key = classifyTrafficSource({ source, medium: med }).key;
  const tag = String(camp || "").normalize("NFC");
  if (META_PAID.has(key) && tags.has(tag)) return `tag:${tag}`;
  if (key === "naver") return naverLine(src === "(none)" ? ref : "");
  return key;
}

function slugLine(row, slug, tags) {
  const source = slug?.UtmSource || deriveUtm(slug?.SourceLabel || row.label);
  const medium = slug?.UtmMedium || "marketing-slug";
  const tag = slug?.UtmCampaign || row.slug;
  const key = classifyTrafficSource({ source, medium }).key;
  return META_PAID.has(key) && tags.has(tag) ? `tag:${tag}` : key;
}

// 관리자 analytics.js normalizeSubmissionSource 와 같은 규칙(접수 출처는 이미 채널 키로 저장된다)
export function normalizeLeadSource(value) {
  const key = String(value || "homepage")
    .normalize("NFC")
    .toLowerCase();
  if (SOURCE_CHANNELS[key] || key === "homepage" || key === "manual")
    return key;
  if (key.includes("facebook") || key.includes("instagram")) return "meta";
  if (key.includes("google")) return "google";
  if (key.includes("naver")) return "naver";
  if (key.includes("youtube")) return "youtube";
  if (key.includes("kakao") || key.includes("daum")) return "kakao";
  return "other";
}

export function leadLine(row, tags, forms) {
  if (Number(row.metaForm)) {
    // 폴러가 캠페인 ID 를 비워 둔 리드가 있어 캠페인 이름(MetaCampaign)으로도 찾는다
    const id = String(row.metaCampaignId || "");
    const name = String(row.metaCampaign || "").normalize("NFC");
    for (const [fid, fname] of forms) if (fid === id || (name && fname === name)) return `form:${fid}`;
    return "meta_form";
  }
  let key = normalizeLeadSource(row.firstSource || row.source);
  if (key === "meta") key = "meta_ad";
  if (META_PAID.has(key)) {
    const tag = String(row.firstCampaign || row.campaign || "").normalize(
      "NFC",
    );
    return tags.has(tag) ? `tag:${tag}` : key;
  }
  if (key === "naver") return naverLine(row.firstReferrer);
  // 출처 표시 없이 들어온 홈페이지 접수는 방문 쪽 Direct 와 짝이다(유입·통계 소스별 전환율과 같다)
  if (key === "homepage") return "direct";
  return key;
}
