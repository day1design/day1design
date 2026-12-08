// 유입 퍼널(analytics-funnel.js) 가드: 새 Meta 캠페인이 광고 링크만으로 맞는 줄에 붙고,
// 방문·접수가 같은 규칙으로 그 줄에 모이는지 확인한다. 링크 예시는 2026-12-08 운영 캠페인 5개의 실제 값이다.
import test from "node:test";
import assert from "node:assert/strict";
import {
  leadLine,
  metaDestination,
  naverLine,
  trafficLine,
} from "../src/routes/analytics-funnel.js";
import { normalizeCreativeCopy } from "../src/routes/meta-ads.js";

const slugs = {
  "meta-traffic-campaign-01": {
    UtmCampaign: "",
    TargetUrl: "https://day1design.co.kr/pages/portfolio",
  },
};

test("광고 링크로 도착지를 가른다", () => {
  assert.deepEqual(
    metaDestination(["https://day1design.co.kr/r/meta-traffic-campaign-01"], slugs),
    { dest: "site", path: "/pages/portfolio", tag: "meta-traffic-campaign-01" },
  );
  assert.deepEqual(metaDestination(["", "http://instagram.com/day1design_marketing"]), {
    dest: "profile",
    handle: "day1design_marketing",
    channel: "instagram_mkt",
  });
  assert.deepEqual(metaDestination(["https://day1design.co.kr/lp/all"]), {
    dest: "landing",
    path: "/lp/all",
    tag: "lp-all",
  });
  assert.deepEqual(metaDestination(["http://fb.me/"]), { dest: "form" });
  assert.deepEqual(metaDestination([]), { dest: "unknown" });
});

test("문구가 여러 안인 영상 광고도 버튼 링크를 남긴다", () => {
  const copy = normalizeCreativeCopy({
    asset_feed_spec: { titles: [{ text: "무료견적받기" }] },
    object_story_spec: {
      video_data: {
        call_to_action: {
          type: "LEARN_MORE",
          value: { link: "https://day1design.co.kr/r/meta-traffic-campaign-01" },
        },
      },
    },
  });
  assert.equal(copy.linkUrl, "https://day1design.co.kr/r/meta-traffic-campaign-01");
  assert.equal(copy.variants.length, 1);
});

test("방문은 캠페인 꼬리표가 있는 Meta 광고만 그 캠페인 줄로, 네이버는 들어온 곳으로 나눈다", () => {
  const tags = new Set(["lp-all", "meta-traffic-campaign-01"]);
  assert.equal(trafficLine({ src: "meta", med: "paid", ref: "", camp: "lp-all" }, tags), "tag:lp-all");
  assert.equal(
    trafficLine({ src: "ig", med: "paid", ref: "", camp: "6940687486065" }, tags),
    "instagram_ad",
  );
  assert.equal(
    trafficLine({ src: "(none)", med: "", ref: "pcmap.place.naver.com", camp: "" }, tags),
    "naver_place",
  );
  assert.equal(
    trafficLine({ src: "(none)", med: "", ref: "blog.naver.com", camp: "" }, tags),
    "naver_blog",
  );
  assert.equal(
    trafficLine({ src: "(none)", med: "", ref: "m.search.naver.com", camp: "" }, tags),
    "naver_search",
  );
  assert.equal(trafficLine({ src: "viral-clip", med: "viral", ref: "", camp: "" }, tags), "viral_clip");
  assert.equal(trafficLine({ src: "(none)", med: "", ref: "", camp: "" }, tags), "direct");
});

test("접수는 처음 들어온 경로로, 잠재고객 폼은 Meta 캠페인 ID로 줄을 찾는다", () => {
  const tags = new Set(["lp-all"]);
  const forms = new Map([["52588871708469", "261125_입력양식"]]);
  assert.equal(
    leadLine({ metaForm: 1, metaCampaignId: "52588871708469" }, tags, forms),
    "form:52588871708469",
  );
  assert.equal(
    leadLine({ metaForm: 1, metaCampaignId: "", metaCampaign: "261125_입력양식" }, tags, forms),
    "form:52588871708469",
  );
  assert.equal(leadLine({ metaForm: 1, metaCampaignId: "", metaCampaign: "" }, tags, forms), "meta_form");
  assert.equal(
    leadLine({ firstSource: "meta", source: "meta", firstCampaign: "lp-all" }, tags, forms),
    "tag:lp-all",
  );
  assert.equal(
    leadLine({ firstSource: "meta", source: "instagram_mkt", firstCampaign: "" }, tags, forms),
    "meta_ad",
  );
  assert.equal(
    leadLine({ firstSource: "naver", firstReferrer: "https://m.place.naver.com/" }, tags, forms),
    "naver_place",
  );
  assert.equal(leadLine({ firstSource: "", source: "homepage" }, tags, forms), "direct");
  assert.equal(leadLine({ firstSource: "", source: "manual" }, tags, forms), "manual");
  assert.equal(leadLine({ firstSource: "viral_blog" }, tags, forms), "viral_blog");
  assert.equal(naverLine(""), "naver_search");
});
