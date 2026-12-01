// 광고 화면 미리보기 가드 (2026-12-01 고객 요청: 썸네일 크게 보기 · 영상 유지 꺾은선 · 유입통계에서 넘어오기)
//
// 1) 큰 미리보기는 작은 썸네일과 다른 R2 자리(meta-ads/thumbs-lg/)에 둔다. 영상은 원본 비율을 지키려고
//    영상의 대표 썸네일을 쓰고, fbcdn 이 아닌 주소는 받지 않는다. 한 번에 받는 미스는 6건까지다.
// 2) 영상 유지 곡선은 화면의 기간·광고만 insights 한 번(level=ad, ad.id 필터)으로 받고 캐시에 둔다.
//    실패도 기억해 화면을 열 때마다 Graph 를 다시 부르지 않는다.
// 3) 광고별 효율 행에 링크 주소(linkUrl)를 싣는다. 유입통계의 랜딩 이름(lp-all 등)으로 광고를 찾는 근거다.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { handleMetaAds, parseVideoCurve } from "../src/routes/meta-ads.js";
import { sign as signJwt } from "../src/lib/jwt.js";

const JWT_SECRET = "preview-secret";
const R2_PUBLIC_BASE = "https://pub-test.r2.dev";

async function adminCookie() {
  const jwt = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  return `day1_admin=${encodeURIComponent(jwt)}`;
}
async function get(path) {
  return handleMetaAds(
    new Request(`https://api.example.test/api/meta-ads${path}`, {
      headers: { cookie: await adminCookie() },
    }),
    env,
    { waitUntil() {} },
  );
}

let env;
let puts;
let have;
let originalCaches;
let originalFetch;
beforeEach(() => {
  originalCaches = globalThis.caches;
  originalFetch = globalThis.fetch;
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const k = key?.url || String(key);
        return store.has(k) ? new Response(store.get(k)) : undefined;
      },
      async put(key, response) {
        store.set(key?.url || String(key), await response.text());
      },
    },
  };
  puts = [];
  have = new Set();
  env = {
    JWT_SECRET,
    R2_PUBLIC_BASE,
    META_AD_ACCESS_TOKEN: "tok",
    META_AD_ACCOUNT_ID: "123",
    IMAGES: {
      async head(key) {
        return have.has(key) ? { key } : null;
      },
      async put(key, body, opts) {
        have.add(key);
        puts.push({ key, opts });
      },
    },
  };
});
afterEach(() => {
  globalThis.caches = originalCaches;
  globalThis.fetch = originalFetch;
});

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const jpeg = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });

// ─── 1) 큰 미리보기 ───────────────────────────────
test("size=lg: 영상 소재는 영상의 대표 썸네일(원본 비율)을 meta-ads/thumbs-lg/ 에 복사한다", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("graph.facebook.com/v18.0/cr1?")) {
      return json({
        video_id: "777",
        thumbnail_url: "https://scontent.xx.fbcdn.net/square.jpg",
      });
    }
    if (u.includes("graph.facebook.com/v18.0/777?")) {
      return json({
        thumbnails: {
          data: [
            { uri: "https://scontent.xx.fbcdn.net/other.jpg" },
            { uri: "https://scontent.xx.fbcdn.net/preferred.jpg", is_preferred: true },
          ],
        },
      });
    }
    return jpeg();
  };
  const body = await (await get("/thumbs?size=lg&ids=cr1")).json();
  assert.equal(body.urls.cr1, `${R2_PUBLIC_BASE}/meta-ads/thumbs-lg/cr1`);
  assert.deepEqual(puts.map((p) => p.key), ["meta-ads/thumbs-lg/cr1"]);
  // 상자 크기를 함께 물어 정사각 썸네일은 예비로만 받는다
  assert.match(calls[0], /thumbnail_width=720/);
  assert.equal(calls.at(-1), "https://scontent.xx.fbcdn.net/preferred.jpg");
  assert.equal(calls.length, 3, "크리에이티브·영상 Graph 2회 + 이미지 1회");
});

test("size=lg: 작은 썸네일 자리와 섞이지 않고, 이미 있으면 외부 호출이 없다", async () => {
  have.add("meta-ads/thumbs/cr1");
  have.add("meta-ads/thumbs-lg/cr2");
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("graph.facebook.com")) return json({ image_url: "https://scontent.xx.fbcdn.net/full.jpg" });
    return jpeg();
  };
  const body = await (await get("/thumbs?size=lg&ids=cr1,cr2")).json();
  assert.equal(body.urls.cr2, `${R2_PUBLIC_BASE}/meta-ads/thumbs-lg/cr2`);
  assert.equal(body.urls.cr1, `${R2_PUBLIC_BASE}/meta-ads/thumbs-lg/cr1`);
  assert.deepEqual(puts.map((p) => p.key), ["meta-ads/thumbs-lg/cr1"], "작은 썸네일이 있어도 큰 것은 따로 받는다");

  // 기본(size 없음)은 기존 자리를 그대로 쓴다
  globalThis.fetch = async () => {
    throw new Error("R2 에 있으면 외부 호출이 없어야 한다");
  };
  const small = await (await get("/thumbs?ids=cr1")).json();
  assert.equal(small.urls.cr1, `${R2_PUBLIC_BASE}/meta-ads/thumbs/cr1`);
});

test("size=lg: fbcdn 이 아닌 주소는 받지 않는다", async () => {
  const fetched = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes("graph.facebook.com")) {
      return json({ image_url: "https://evil.example/x.jpg", thumbnail_url: "http://scontent.xx.fbcdn.net/plain.jpg" });
    }
    return jpeg();
  };
  const body = await (await get("/thumbs?size=lg&ids=cr9")).json();
  assert.equal(body.urls.cr9, null);
  assert.equal(puts.length, 0);
  assert.equal(fetched.filter((u) => !u.includes("graph.facebook.com")).length, 0);
});

test("[가드] size=lg: 한 번에 받는 미스는 6건까지이고, 실패는 기억해 다시 부르지 않는다", async () => {
  let graph = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("graph.facebook.com")) {
      graph += 1;
      return json({ error: { message: "gone" } }, 400);
    }
    return jpeg();
  };
  const ids = Array.from({ length: 12 }, (_, i) => `g${i}`).join(",");
  const first = await (await get(`/thumbs?size=lg&ids=${ids}`)).json();
  assert.equal(graph, 6, "미스 처리는 6건으로 끊는다");
  assert.equal(Object.values(first.urls).filter((v) => v === null).length, 12);
  assert.deepEqual(first.pending, ["g6", "g7", "g8", "g9", "g10", "g11"], "미뤄진 것만 pending 으로 알린다");
  await get(`/thumbs?size=lg&ids=${ids}`);
  assert.equal(graph, 12, "두 번째 호출은 기억하지 않은 나머지 6건만 부른다");
  await get(`/thumbs?size=lg&ids=${ids}`);
  assert.equal(graph, 12, "실패를 기억하는 동안 외부 호출이 늘지 않는다");
});

// ─── 2) 영상 유지 곡선 ─────────────────────────────
const CURVE = [100, 67, 33, 19, 12, 9, 6, 5, 4, 3, 3, 3, 2, 2, 2, 2, 0, 0, 0, 0, 0, 0];

test("parseVideoCurve: 22칸을 0~100 정수로 다듬고, 값이 없거나 평평하면 null", () => {
  assert.deepEqual(
    parseVideoCurve({ video_play_curve_actions: [{ action_type: "video_view", value: CURVE }] }),
    CURVE,
  );
  assert.deepEqual(
    parseVideoCurve({ video_play_curve_actions: [{ action_type: "video_view", value: [100, "48.6", -3, 140] }] }),
    [100, 49, 0, 100],
  );
  assert.equal(parseVideoCurve({}), null);
  assert.equal(parseVideoCurve({ video_play_curve_actions: [{ action_type: "video_view", value: [100, 0, 0] }] }), null);
  assert.equal(
    parseVideoCurve({ video_play_curve_actions: [{ action_type: "video_view", value: Array(30).fill(50) }] }).length,
    22,
  );
});

test("[가드] 영상 유지 곡선: 화면의 기간·광고만 insights 한 번으로 받고, 같은 요청은 캐시에서 꺼낸다", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(new URL(String(url)));
    return json({
      data: [
        { ad_id: "111", video_play_curve_actions: [{ action_type: "video_view", value: CURVE }] },
        { ad_id: "222", video_play_curve_actions: [] },
        { ad_id: "999", video_play_curve_actions: [{ action_type: "video_view", value: CURVE }] },
      ],
    });
  };
  const qs = "/video-curves?range=custom&start=2026-11-24&end=2026-11-30&ids=222,111,bad/id,111";
  const first = await (await get(qs)).json();
  assert.equal(calls.length, 1);
  const p = calls[0].searchParams;
  assert.equal(calls[0].pathname, "/v18.0/act_123/insights");
  assert.equal(p.get("level"), "ad");
  assert.equal(p.get("fields"), "ad_id,video_play_curve_actions");
  assert.deepEqual(JSON.parse(p.get("time_range")), { since: "2026-11-24", until: "2026-11-30" });
  assert.deepEqual(JSON.parse(p.get("filtering")), [{ field: "ad.id", operator: "IN", value: ["111", "222"] }]);
  assert.deepEqual(first.curves, { 111: CURVE }, "요청하지 않은 광고와 곡선 없는 광고는 싣지 않는다");
  assert.deepEqual(first.range, { startDate: "2026-11-24", endDate: "2026-11-30" });

  // 순서만 바뀐 같은 요청 → 외부 호출 없음
  const again = await (await get("/video-curves?range=custom&start=2026-11-24&end=2026-11-30&ids=111,222")).json();
  assert.equal(calls.length, 1);
  assert.deepEqual(again.curves, first.curves);
});

test("[가드] 영상 유지 곡선: 광고는 25개까지만 묻고, 없으면 Graph 를 부르지 않는다", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(new URL(String(url)));
    return json({ data: [] });
  };
  const empty = await (await get("/video-curves?range=7&ids=")).json();
  assert.deepEqual(empty.curves, {});
  assert.equal(calls.length, 0);

  const ids = Array.from({ length: 40 }, (_, i) => String(1000 + i)).join(",");
  await get(`/video-curves?range=7&ids=${ids}`);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].searchParams.get("filtering"))[0].value.length, 25);
});

test("[가드] 영상 유지 곡선: 받지 못하면 빈 결과(unavailable)를 주고 그 실패를 기억한다", async () => {
  let n = 0;
  globalThis.fetch = async () => {
    n += 1;
    return json({ error: { message: "User request limit reached", code: 17 } }, 400);
  };
  const first = await (await get("/video-curves?range=30&ids=111")).json();
  assert.equal(first.ok, true);
  assert.equal(first.unavailable, true);
  assert.deepEqual(first.curves, {});
  await get("/video-curves?range=30&ids=111");
  assert.equal(n, 1, "실패를 기억하는 동안 다시 부르지 않는다");
});

test("영상 유지 곡선: 인증 없으면 401", async () => {
  const res = await handleMetaAds(
    new Request("https://api.example.test/api/meta-ads/video-curves?range=7&ids=111"),
    env,
    { waitUntil() {} },
  );
  assert.equal(res.status, 401);
});

// ─── 3) 광고별 효율의 링크 주소 ─────────────────────
test("광고별 효율 행에 광고의 링크 주소(linkUrl)를 싣는다", async () => {
  let adsSql = "";
  env.DB = {
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        async all() {
          if (/FROM MetaAdsAd a/.test(sql)) {
            adsSql = sql;
            return {
              results: [
                {
                  AdId: "52589226195469",
                  AdName: "261125_랜딩_N5",
                  CreativeLinkUrl: "https://day1design.co.kr/lp/all",
                  Impressions: 10,
                },
              ],
            };
          }
          return { results: [] };
        },
        async first() {
          return { n: 1 };
        },
      };
    },
  };
  const body = await (await get("/ads?range=7")).json();
  assert.match(adsSql, /MAX\(CreativeLinkUrl\) AS CreativeLinkUrl/);
  assert.equal(body.ads[0].linkUrl, "https://day1design.co.kr/lp/all");
});
