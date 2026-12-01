// ─── 상담신청 메모 쓰레드 + 회차 조회 ───
// D1 EstimateMemos 테이블. 1 건당 여러 메모 (쓰레드형).
//   GET    /api/estimates/:id/memos        → 해당 상담의 메모 목록 (오래된 순)
//   POST   /api/estimates/:id/memos        → 새 메모 추가
//   PATCH  /api/estimates/:id/memos/:mid   → 메모 수정
//   DELETE /api/estimates/:id/memos/:mid   → 메모 삭제
//   GET    /api/estimates/:id/history      → 같은 연락처·이메일 접수 회차(목록 색인에서 찾는다)

import { jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin } from "../lib/auth.js";
import { createServices } from "../lib/services.js";
import {
  historyFromIndex,
  loadEstimateIndex,
  readListVersion,
} from "../lib/estimate-list.js";

// -- memos ----------------------------------------------------

export async function handleMemos(
  request,
  env,
  ctx,
  estimateId,
  memoId,
  services = createServices(env),
) {
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");

  if (request.method === "GET") return listMemos(env, estimateId, services);
  if (request.method === "POST")
    return createMemo(request, env, estimateId, services);
  if (memoId && request.method === "PATCH")
    return updateMemo(request, env, memoId, services);
  if (memoId && request.method === "DELETE")
    return deleteMemo(env, memoId, services);
  return jsonError(404, "Not Found");
}

async function listMemos(env, estimateId, services) {
  const records = await services.estimateMemos.listAll({
    where: { EstimateId: estimateId },
    sort: [{ field: "CreatedAt", direction: "asc" }],
  });
  const memos = records.map((r) => ({
    id: r.id,
    estimateId: r.fields.EstimateId || "",
    body: r.fields.Body || "",
    author: r.fields.Author || "",
    createdAt: r.fields.CreatedAt || "",
    updatedAt: r.fields.UpdatedAt || "",
  }));
  return jsonOk({ memos });
}

async function createMemo(request, env, estimateId, services) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const text = String(body.body || "").trim();
  if (!text) return jsonError(400, "Body required");
  if (text.length > 4000) return jsonError(400, "Body too long");

  const author = String(body.author || "")
    .trim()
    .slice(0, 40);
  const now = new Date().toISOString();
  const record = await services.estimateMemos.create({
    EstimateId: estimateId,
    Body: text,
    Author: author,
    CreatedAt: now,
    UpdatedAt: now,
  });
  return jsonOk({
    memo: {
      id: record.id,
      estimateId,
      body: text,
      author,
      createdAt: now,
      updatedAt: now,
    },
  });
}

async function updateMemo(request, env, memoId, services) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const text = String(body.body || "").trim();
  if (!text) return jsonError(400, "Body required");
  if (text.length > 4000) return jsonError(400, "Body too long");
  const now = new Date().toISOString();
  const record = await services.estimateMemos.update(memoId, {
    Body: text,
    UpdatedAt: now,
  });
  return jsonOk({
    memo: {
      id: record.id,
      estimateId: record.fields.EstimateId || "",
      body: record.fields.Body || "",
      author: record.fields.Author || "",
      createdAt: record.fields.CreatedAt || "",
      updatedAt: record.fields.UpdatedAt || "",
    },
  });
}

async function deleteMemo(env, memoId, services) {
  await services.estimateMemos.delete(memoId);
  return jsonOk({ deleted: memoId });
}

// -- history (회차 조회) --------------------------------------

// 예전에는 상세를 열 때마다 접수 전체를 모든 항목째 읽어(최대 5000행) 같은 고객을 찾았다.
// 이제 상담신청 목록이 쓰는 요약 색인(버전 키 엣지 캐시)에서 찾는다. 데이터가 그대로면 D1 은 버전 한 행만 읽는다.
// 색인은 「작성중」을 빼므로 작성중 건은 회차에 넣지 않는다(사용자 결정 2026-12-01 "니 추천안으로").
async function loadCurrentIndex(env, ctx) {
  return loadEstimateIndex(env, ctx, await readListVersion(env.DB));
}

export async function handleHistory(
  request,
  env,
  ctx,
  estimateId,
  services = createServices(env),
  loadIndex = loadCurrentIndex,
) {
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");

  const index = await loadIndex(env, ctx);
  // 색인에 없는 접수(작성중 등)를 열었을 때만 그 한 건을 읽어 연락처·이메일을 얻는다
  let current = null;
  if (!index.entries.some((e) => e.id === estimateId)) {
    try {
      const rec = await services.estimates.get(estimateId);
      current = { Phone: rec.fields.Phone, Email: rec.fields.Email };
    } catch (e) {
      if (e.notFound) return jsonError(404, "Estimate not found");
      throw e;
    }
  }
  return jsonOk(historyFromIndex(index, estimateId, current));
}
