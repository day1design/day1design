import { runAppointmentAutomation, createDailyBriefing } from './crm-automation.js';
import { createCrmSensDeliveryAdapter } from './crm-sens.js';
import { createCrmTenantDeliveryAdapter, decryptCredentials, deliveryMissingFields } from './crm-delivery.js';
import { processPushBatch } from './crm-push.js';
import { createDueAppointmentNotifications } from './crm-notifications.js';
import { processPlatformSubscriptionPushBatch } from './crm-platform-notifications.js';

export async function runCrmScheduled(env, { now = new Date(), pushSend = null } = {}) {
  if (env.CRM_ENABLED !== 'true') return { enabled: false };
  const automationEnabled = env.CRM_AUTOMATION_ENABLED === 'true';
  const pushEnabled = env.CRM_PUSH_ENABLED === 'true';
  const pushTenants = new Set(String(env.CRM_PUSH_TENANTS || '').split(',').map((value) => value.trim()).filter(Boolean));
  const db=env.DB, at=new Date(now).toISOString();
  let tenantDeliveryAvailable = false;
  if (!automationEnabled && !pushEnabled && env.CRM_INTEGRATION_ENCRYPTION_KEY) {
    try { tenantDeliveryAvailable = Boolean((await db.prepare("SELECT tenant_id FROM CrmTenantDeliverySettings WHERE enabled=1 LIMIT 1").first())?.tenant_id); } catch {}
  }
  if (!automationEnabled && !pushEnabled && !tenantDeliveryAvailable) return { enabled: false };
  const legacyDeliveryAdapter = env.CRM_CUSTOMER_DELIVERY_ENABLED === 'true' ? createCrmSensDeliveryAdapter(env) : null;
  const tenantDeliveryAdapter = env.CRM_INTEGRATION_ENCRYPTION_KEY ? createCrmTenantDeliveryAdapter(env, db) : null;
  const state=await db.prepare("SELECT cursor FROM CrmSchedulerCursors WHERE key='tenants'").first();
  const tenants=(await db.prepare("SELECT id FROM CrmTenants WHERE id>? AND id<>'platform' AND suspended=0 ORDER BY id LIMIT 6").bind(state?.cursor || '').all()).results || [];
  const kst=new Date(new Date(now).getTime()+9*3600000), date=kst.toISOString().slice(0,10), summaries=[];
  for(const tenant of tenants.slice(0,5)) {
    let tenantConfigured = false;
    let tenantActivationAt = null;
    if (tenantDeliveryAdapter) {
      try {
        const setting = await db.prepare('SELECT * FROM CrmTenantDeliverySettings WHERE tenant_id=? AND enabled=1').bind(tenant.id).first();
        if (setting) {
          const credentials = await decryptCredentials(env, setting.credentials_ciphertext, tenant.id);
          tenantConfigured = deliveryMissingFields(setting, credentials).length === 0;
          if (tenantConfigured) tenantActivationAt = setting.activation_at || setting.updated_at;
        }
      } catch {}
    }
    const tenantAutomationEnabled = automationEnabled || tenantConfigured;
    const tenantBriefingEnabled = tenantAutomationEnabled || (pushEnabled && pushTenants.has(tenant.id));
    const deliveryAdapter = tenantConfigured ? tenantDeliveryAdapter : legacyDeliveryAdapter;
    let result={processed:0,next_cursor:null};
    // 매분 돈다. 이 테넌트의 커서 두 개(리마인드 진행·오늘 브리핑 완료)를 한 번에 읽고,
    // 값이 바뀐 때만 쓴다. 예전에는 할 일이 없어도 매분 커서를 다시 써서 하루 수천 행을 썼다.
    const reminderKey='reminders:'+tenant.id, briefingKey='briefing:'+tenant.id;
    const cursors=new Map(((await db.prepare('SELECT key,cursor FROM CrmSchedulerCursors WHERE key IN (?,?)').bind(reminderKey,briefingKey).all()).results || []).map((row)=>[row.key,row.cursor]));
    if (tenantAutomationEnabled) {
      const previous=cursors.get(reminderKey) ?? null;
      result=await runAppointmentAutomation(db,{tenantId:tenant.id,now,limit:20,cursor:previous || null,deliveryAdapter,minimumDueAt:tenantConfigured ? tenantActivationAt : null});
      if ((result.next_cursor ?? null) !== previous) await db.prepare('INSERT INTO CrmSchedulerCursors(key,cursor,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at').bind(reminderKey,result.next_cursor ?? null,at).run();
    }
    let push=null;
    const appNotifications = await createDueAppointmentNotifications(db, { tenantId: tenant.id, now, limit: 50 });
    if (pushEnabled) {
      push=await processPushBatch(db,{env,tenantId:tenant.id,now,send:pushSend || undefined});
    }
    // 일간 브리핑은 하루 한 번이면 된다. 오늘 대표 전원에게 만들었으면 커서에 날짜를 남기고
    // 그날 남은 시간(10~24시, 매분)에는 대표 목록·기존 브리핑 조회를 다시 하지 않는다.
    if(tenantBriefingEnabled && kst.getUTCHours()>=10 && cursors.get(briefingKey)!==date){
      const owners=(await db.prepare("SELECT id FROM CrmUsers WHERE tenant_id=? AND active=1 AND role='owner' ORDER BY id LIMIT 21").bind(tenant.id).all()).results || [];
      if(owners.length>20)throw new Error('briefing_owner_limit');
      const yesterday=new Date(kst.getTime()-86400000).toISOString().slice(0,10);
      for(const owner of owners) await createDailyBriefing(db,{tenantId:tenant.id,recipientId:owner.id,date,startDate:yesterday,endDate:yesterday,createdAt:now,now});
      if(owners.length) await db.prepare('INSERT INTO CrmSchedulerCursors(key,cursor,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at').bind(briefingKey,date,at).run();
    }
    summaries.push({tenant_id:tenant.id,processed:result.processed,app_notifications:appNotifications,push});
  }
  const nextTenantCursor=tenants.length>5?tenants[4].id:null;
  if ((state?.cursor ?? null) !== nextTenantCursor) await db.prepare("INSERT INTO CrmSchedulerCursors(key,cursor,updated_at) VALUES('tenants',?,?) ON CONFLICT(key) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at").bind(nextTenantCursor,at).run();
  let platformPush = null;
  if (pushEnabled) platformPush = await processPlatformSubscriptionPushBatch(db, { env, now, send: pushSend || undefined });
  return {enabled:true,tenants:summaries,platform_push:platformPush};
}
