
"use strict";
/*
 * Royal Man: pagamentos pelo Mercado Pago.
 *
 *   createPayment  (chamada pelo site)   cria o Pix ou cobra o cartão
 *   mpWebhook      (chamada pelo MP)     confirma pagamento e estorno
 *   refundOrder    (chamada pelo painel) estorna pelo Mercado Pago
 *
 * Segredos (nunca ficam no site):
 *   firebase functions:secrets:set MP_ACCESS_TOKEN
 *   firebase functions:secrets:set MP_WEBHOOK_SECRET
 */
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const { FieldValue } = admin.firestore;

setGlobalOptions({ region: "southamerica-east1", maxInstances: 10 });

const MP_ACCESS_TOKEN = defineSecret("APP_USR-4619546497159854-120208-a69732bd8b4bc1bb5b472d70b298a65d-312442131");
const MP_WEBHOOK_SECRET = defineSecret("75796042b1af84352066ff23ca34e20499e63cacd512de80dd6b5f3404dc4519");

const PIX_MINUTES = 30;

/* ---------------- utilidades ---------------- */
const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const brl = (n) => (+n || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const uid = () => crypto.randomBytes(6).toString("hex");
const digits = (s) => String(s || "").replace(/\D/g, "");

async function mp(method, path, body, idem, extra) {
  const headers = Object.assign(
    { Authorization: "Bearer " + MP_ACCESS_TOKEN.value(), "Content-Type": "application/json" },
    idem ? { "X-Idempotency-Key": idem } : {},
    extra || {}
  );
  const res = await fetch("https://api.mercadopago.com" + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* resposta sem JSON */ }
  if (!res.ok) {
    const err = new Error("Mercado Pago respondeu " + res.status);
    err.status = res.status;
    err.body = json || text;
    throw err;
  }
  return json;
}

function fill(tpl, o, extra) {
  const v = Object.assign(
    {
      cliente: String(o.name || "").split(" ")[0],
      pedido: o.num,
      total: brl(o.total),
      rastreio: o.tracking || "a definir",
      itens: (o.items || [])
        .map((i) => "• " + i.qty + "x " + i.name + " (" + [i.color, i.size].filter(Boolean).join(", ") + ")")
        .join("\n"),
    },
    extra || {}
  );
  return String(tpl || "").replace(/\{(\w+)\}/g, (m, k) => (v[k] !== undefined ? v[k] : m));
}

/* Monta o e-mail no mesmo formato que o site grava na coleção "mail". */
function buildMail(cfg, type, o, extra, force) {
  const t = cfg.templates && cfg.templates[type];
  if (!t || (!t.on && !force)) return null;
  const vars = Object.assign({ loja: cfg.storeName || "" }, extra || {});
  const id = uid() + uid();
  return {
    id,
    doc: {
      id, t: Date.now(), type, to: o.email, name: o.name, orderNum: o.num,
      subject: fill(t.assunto, o, vars), body: fill(t.corpo, o, vars), status: "fila",
    },
    activity: "E-mail “" + t.nome + "” gerado para " + o.name,
  };
}

/* ---------------- conferência do valor ----------------
 * O pedido é gravado pelo navegador do cliente. Antes de cobrar, o servidor
 * refaz a conta com os preços que estão no banco e recusa pedido com total
 * menor do que o devido. */
function couponOk(cp, sub) {
  if (!cp || !cp.active) return false;
  if (cp.expires && new Date(cp.expires + "T23:59:59-03:00") < new Date()) return false;
  if (cp.maxUses && (+cp.uses || 0) >= cp.maxUses) return false;
  if (cp.min && sub < cp.min) return false;
  return true;
}

async function expectedTotal(o, cfg) {
  const ids = [...new Set((o.items || []).map((i) => i.productId))];
  const snaps = await Promise.all(ids.map((id) => db.doc("products/" + id).get()));
  const products = {};
  snaps.forEach((s) => { if (s.exists) products[s.id] = s.data(); });

  let sub = 0;
  for (const it of o.items || []) {
    const p = products[it.productId];
    const qty = Math.floor(+it.qty);
    if (!p || !(qty > 0)) throw new HttpsError("failed-precondition", "Um item deste pedido não está mais disponível. Faça um novo pedido.");
    const v = (p.variants || []).find((x) => x.colorId === it.colorId && x.size === it.size);
    if (!v) throw new HttpsError("failed-precondition", "Um item deste pedido não está mais disponível. Faça um novo pedido.");
    sub += r2(((+p.price || 0) + (+v.extra || 0)) * (1 - (+p.discount || 0) / 100)) * qty;
  }
  sub = r2(sub);

  let disc = 0;
  if (o.coupon) {
    const c = await db.doc("coupons/" + o.coupon).get();
    const cp = c.exists ? c.data() : null;
    if (couponOk(cp, sub)) disc = cp.type === "pct" ? r2(sub * cp.value / 100) : Math.min(sub, +cp.value || 0);
  }
  const after = r2(sub - disc);
  const ship = sub === 0 ? 0 : (after >= (+cfg.freeOver || 0) ? 0 : (+cfg.flatShip || 0));
  const total = r2(after + ship);
  const pixOff = o.method === "pix" && cfg.pixDiscount ? r2(total * cfg.pixDiscount / 100) : 0;
  return r2(total - pixOff);
}

async function storeConfig() {
  const s = await db.doc("config/store").get();
  return s.exists ? s.data() : {};
}

/* ---------------- baixa do pagamento ---------------- */
async function applyPaid(p) {
  const num = parseInt(p.external_reference, 10);
  if (!num) return;
  const ref = db.doc("orders/" + num);
  const cfg = await storeConfig();
  const payId = String(p.id);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const o = snap.data();
    const pay = o.payment || {};
    const now = Date.now();
    const activity = (o.activity || []).slice();

    if (pay.status !== "pendente") {
      if (pay.mpPaymentId !== payId && !(pay.mpExtra || []).includes(payId)) {
        activity.push({ t: now, msg: "Atenção: o Mercado Pago recebeu outro pagamento (" + payId + ") para este pedido, que já não estava pendente. Confira e estorne se for duplicado." });
        tx.update(ref, { activity, "payment.mpExtra": FieldValue.arrayUnion(payId) });
      }
      return;
    }
    if ((+p.transaction_amount || 0) + 0.01 < o.total || (p.currency_id && p.currency_id !== "BRL")) {
      if (!(pay.mpExtra || []).includes(payId)) {
        activity.push({ t: now, msg: "Atenção: pagamento " + payId + " de " + brl(p.transaction_amount) + " é menor que o total do pedido. Não foi dado como pago." });
        tx.update(ref, { activity, "payment.mpExtra": FieldValue.arrayUnion(payId) });
      }
      return;
    }

    /* leituras antes das gravações */
    const ids = [...new Set((o.items || []).map((i) => i.productId))];
    const prodSnaps = [];
    for (const id of ids) prodSnaps.push(await tx.get(db.doc("products/" + id)));
    const cpRef = o.coupon ? db.doc("coupons/" + o.coupon) : null;
    const cpSnap = cpRef ? await tx.get(cpRef) : null;

    prodSnaps.forEach((s) => {
      if (!s.exists) return;
      const variants = (s.data().variants || []).map((v) => Object.assign({}, v));
      (o.items || []).filter((i) => i.productId === s.id).forEach((it) => {
        const v = variants.find((x) => x.colorId === it.colorId && x.size === it.size);
        if (v) v.stock = Math.max(0, (+v.stock || 0) - it.qty);
      });
      tx.update(s.ref, { variants });
    });
    if (cpSnap && cpSnap.exists) tx.update(cpRef, { uses: FieldValue.increment(1) });

    activity.push({ t: now, msg: "Pedido marcado como pago (Mercado Pago)" });
    const mail = buildMail(cfg, "pagamento_confirmado", o);
    if (mail) { tx.set(db.doc("mail/" + mail.id), mail.doc); activity.push({ t: now, msg: mail.activity }); }

    tx.update(ref, {
      "payment.status": "pago",
      "payment.paidAt": now,
      "payment.txId": payId,
      "payment.mpPaymentId": payId,
      "payment.installments": p.installments || 1,
      activity,
    });
  });
}

/* ---------------- baixa do estorno ----------------
 * A verdade é a lista de reembolsos do pagamento no Mercado Pago.
 * Cada reembolso aprovado é lançado uma única vez no pedido. */
async function reconcileRefunds(p) {
  const num = parseInt(p.external_reference, 10);
  if (!num) return;
  const ref = db.doc("orders/" + num);
  const cfg = await storeConfig();
  const mpRefunds = (p.refunds || []).filter((r) => r.status === "approved");
  if (!mpRefunds.length) return;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const o = snap.data();
    const pay = o.payment || {};
    const list = (pay.refunds || []).map((x) => Object.assign({}, x));
    const now = Date.now();
    const fresh = [];

    for (const r of mpRefunds) {
      const id = String(r.id);
      let k = list.find((x) => x.id === id);
      if (k && k.done) continue;
      if (!k) {
        /* pedido de estorno feito pelo painel que ainda não recebeu o id */
        k = list.find((x) => !x.id && !x.done && Math.abs(x.amount - r.amount) < 0.01);
        if (k) k.id = id;
      }
      if (!k) {
        /* estorno feito direto no site do Mercado Pago */
        k = { id, amount: r2(r.amount), restock: false, notify: true, t: now };
        list.push(k);
      }
      k.done = true;
      k.amount = r2(r.amount);
      fresh.push(k);
    }
    if (!fresh.length) return;

    const restock = fresh.some((k) => k.restock);
    const prodSnaps = [];
    if (restock) {
      const ids = [...new Set((o.items || []).map((i) => i.productId))];
      for (const id of ids) prodSnaps.push(await tx.get(db.doc("products/" + id)));
    }

    const activity = (o.activity || []).slice();
    let refunded = r2(pay.refunded || 0);
    for (const k of fresh) {
      refunded = r2(refunded + k.amount);
      activity.push({ t: now, msg: "Reembolso de " + brl(k.amount) + " realizado (Mercado Pago)" });
      if (k.notify) {
        const mail = buildMail(cfg, "reembolso", o, { valor: brl(k.amount) }, true);
        if (mail) { tx.set(db.doc("mail/" + mail.id), mail.doc); activity.push({ t: now, msg: mail.activity }); }
      }
    }
    prodSnaps.forEach((s) => {
      if (!s.exists) return;
      const variants = (s.data().variants || []).map((v) => Object.assign({}, v));
      (o.items || []).filter((i) => i.productId === s.id).forEach((it) => {
        const v = variants.find((x) => x.colorId === it.colorId && x.size === it.size);
        if (v) v.stock = (+v.stock || 0) + it.qty;
      });
      tx.update(s.ref, { variants });
    });

    const upd = { "payment.refunds": list, "payment.refunded": refunded, activity };
    if (refunded >= o.total - 0.005) upd["payment.status"] = "reembolsado";
    tx.update(ref, upd);
  });
}

async function noteChargeback(p) {
  const num = parseInt(p.external_reference, 10);
  if (!num) return;
  const ref = db.doc("orders/" + num);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || (snap.data().payment || {}).chargeback) return;
    const activity = (snap.data().activity || []).concat([{ t: Date.now(), msg: "Atenção: o cliente contestou a compra no cartão (chargeback). Veja o caso no Mercado Pago." }]);
    tx.update(ref, { activity, "payment.chargeback": true });
  });
}

async function syncPayment(p) {
  if (!p || !p.external_reference) return;
  if (p.status === "approved") await applyPaid(p);
  if ((p.refunds || []).length) await reconcileRefunds(p);
  if (p.status === "charged_back") await noteChargeback(p);
}

/* ================= createPayment ================= */
exports.createPayment = onCall({ secrets: [MP_ACCESS_TOKEN] }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Entre na sua conta para pagar.");
  const data = req.data || {};
  const num = parseInt(data.orderNum, 10);
  const method = data.method;
  if (!num || !["pix", "cartao"].includes(method)) throw new HttpsError("invalid-argument", "Pedido inválido.");

  const ref = db.doc("orders/" + num);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Pedido não encontrado.");
  const o = snap.data();
  if (o.customerId !== req.auth.uid) throw new HttpsError("permission-denied", "Este pedido é de outra conta.");
  if (!o.payment || o.payment.status !== "pendente") throw new HttpsError("failed-precondition", "Este pedido já foi pago.");
  if (o.method !== method) throw new HttpsError("failed-precondition", "Forma de pagamento diferente da escolhida no pedido.");

  const cfg = await storeConfig();
  const due = await expectedTotal(o, cfg);
  if (o.total + 0.01 < due) {
    logger.warn("Total do pedido menor que o devido", { num, total: o.total, due });
    throw new HttpsError("failed-precondition", "O valor deste pedido não confere com os preços atuais. Faça um novo pedido ou fale com a loja.");
  }

  const cpf = digits(o.cpf);
  const names = String(o.name || "").trim().split(/\s+/);
  const payer = { email: o.email, first_name: names[0] || "", last_name: names.slice(1).join(" ") };
  if (cpf.length === 11) payer.identification = { type: "CPF", number: cpf };

  /* ---------- Pix ---------- */
  if (method === "pix") {
    const now = Date.now();
    if (o.mp && o.mp.pixCode && o.mp.pixExpires > now + 30e3) return { ok: true, reused: true };
    const seq = (o.pixSeq || 0) + (o.mp && o.mp.pixCode ? 1 : 0);
    const expires = now + PIX_MINUTES * 60e3;
    let p;
    try {
      p = await mp("POST", "/v1/payments", {
        transaction_amount: o.total,
        description: "Pedido #" + num + (cfg.storeName ? " " + cfg.storeName : ""),
        payment_method_id: "pix",
        external_reference: String(num),
        date_of_expiration: new Date(expires + 60e3).toISOString().replace("Z", "+00:00"),
        payer,
      }, "rm-" + num + "-pix-" + seq);
    } catch (e) {
      logger.error("Falha ao criar Pix", { num, status: e.status, body: e.body });
      throw new HttpsError("unavailable", "Não foi possível gerar o código Pix agora. Tente de novo em instantes.");
    }
    const td = (p.point_of_interaction && p.point_of_interaction.transaction_data) || {};
    if (!td.qr_code) {
      logger.error("Pix sem código", { num, id: p.id, status: p.status });
      throw new HttpsError("unavailable", "Não foi possível gerar o código Pix agora. Tente de novo em instantes.");
    }
    await ref.update({
      pixSeq: seq,
      pixExpires: expires,
      mp: { paymentId: String(p.id), pixCode: td.qr_code, pixExpires: expires },
    });
    return { ok: true };
  }

  /* ---------- cartão ---------- */
  const c = data.card || {};
  if (!c.token || !c.payment_method_id) throw new HttpsError("invalid-argument", "Dados do cartão incompletos.");
  const maxInst = Math.max(1, Math.min(12, +cfg.installments || 1));
  const installments = Math.max(1, Math.min(maxInst, parseInt(c.installments, 10) || 1));
  const cardPayer = Object.assign({}, payer);
  if (c.payer && c.payer.email) cardPayer.email = String(c.payer.email);
  if (c.payer && c.payer.identification && c.payer.identification.number) {
    cardPayer.identification = { type: String(c.payer.identification.type || "CPF"), number: digits(c.payer.identification.number) };
  }
  const body = {
    transaction_amount: o.total,
    token: String(c.token),
    installments,
    payment_method_id: String(c.payment_method_id),
    description: "Pedido #" + num + (cfg.storeName ? " " + cfg.storeName : ""),
    external_reference: String(num),
    payer: cardPayer,
  };
  if (c.issuer_id) body.issuer_id = c.issuer_id;

  let p;
  try {
    const idem = "rm-" + num + "-card-" + crypto.createHash("sha256").update(String(c.token)).digest("hex").slice(0, 24);
    p = await mp("POST", "/v1/payments", body, idem);
  } catch (e) {
    logger.error("Falha ao cobrar cartão", { num, status: e.status, body: e.body });
    throw new HttpsError("aborted", "Não foi possível processar o cartão. Confira os dados e tente de novo.");
  }
  if (p.status === "approved") await applyPaid(p);
  else {
    await ref.update({
      activity: FieldValue.arrayUnion({ t: Date.now(), msg: "Cartão: pagamento " + p.id + " com status " + p.status + " (" + (p.status_detail || "") + ")" }),
    });
  }
  return { status: p.status, detail: p.status_detail || "" };
});

/* ================= mpWebhook ================= */
function validSignature(req) {
  const sig = String(req.get("x-signature") || "");
  const reqId = String(req.get("x-request-id") || "");
  let ts = "", v1 = "";
  sig.split(",").forEach((part) => {
    const i = part.indexOf("=");
    if (i < 0) return;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "ts") ts = v;
    if (k === "v1") v1 = v;
  });
  if (!ts || !v1) return false;
  let id = String(req.query["data.id"] || "");
  if (/^[a-z0-9]+$/i.test(id)) id = id.toLowerCase();
  let manifest = "";
  if (id) manifest += "id:" + id + ";";
  if (reqId) manifest += "request-id:" + reqId + ";";
  manifest += "ts:" + ts + ";";
  const calc = crypto.createHmac("sha256", MP_WEBHOOK_SECRET.value()).update(manifest).digest("hex");
  const a = Buffer.from(calc), b = Buffer.from(v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

exports.mpWebhook = onRequest({ secrets: [MP_ACCESS_TOKEN, MP_WEBHOOK_SECRET] }, async (req, res) => {
  if (req.method !== "POST") { res.status(405).end(); return; }
  if (!validSignature(req)) { logger.warn("Webhook com assinatura inválida"); res.status(401).end(); return; }

  const body = req.body || {};
  const type = String(req.query.type || body.type || req.query.topic || "");
  const dataId = String(req.query["data.id"] || (body.data && body.data.id) || "");
  if (type !== "payment" || !/^\d+$/.test(dataId)) { res.status(200).end(); return; }

  try {
    /* Não confia no corpo do aviso: busca o pagamento direto no Mercado Pago. */
    const p = await mp("GET", "/v1/payments/" + dataId);
    await syncPayment(p);
    res.status(200).end();
  } catch (e) {
    logger.error("Falha ao processar webhook", { dataId, status: e.status, body: e.body, msg: e.message });
    res.status(500).end(); /* o Mercado Pago tenta de novo */
  }
});

/* ================= refundOrder ================= */
exports.refundOrder = onCall({ secrets: [MP_ACCESS_TOKEN] }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Entre no painel.");
  const isAdmin = (await db.doc("admins/" + req.auth.uid).get()).exists;
  if (!isAdmin) throw new HttpsError("permission-denied", "Esta conta não tem acesso ao painel.");

  const data = req.data || {};
  const num = parseInt(data.orderNum, 10);
  const amount = r2(data.amount);
  const requestId = String(data.requestId || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 40);
  if (!num || !(amount > 0) || requestId.length < 8) throw new HttpsError("invalid-argument", "Dados do reembolso inválidos.");

  const ref = db.doc("orders/" + num);
  let payId = "", methodPix = false;

  /* 1. registra a intenção, validando o saldo dentro de uma transação */
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Pedido não encontrado.");
    const o = snap.data();
    const pay = o.payment || {};
    if (pay.status !== "pago" || !pay.mpPaymentId) throw new HttpsError("failed-precondition", "Este pedido não tem pagamento pelo Mercado Pago para estornar.");
    const list = (pay.refunds || []).slice();
    if (list.some((x) => x.key === requestId)) throw new HttpsError("already-exists", "Este reembolso já foi enviado.");
    const pending = list.filter((x) => !x.done).reduce((a, x) => a + x.amount, 0);
    const left = r2(o.total - (pay.refunded || 0) - pending);
    if (amount > left + 0.001) throw new HttpsError("failed-precondition", "O valor passa do saldo disponível para reembolso (" + brl(left) + ").");
    payId = pay.mpPaymentId;
    methodPix = o.method === "pix";
    list.push({ id: "", key: requestId, amount, restock: !!data.restock, notify: !!data.notify, t: Date.now(), by: req.auth.uid, done: false });
    tx.update(ref, {
      "payment.refunds": list,
      activity: (o.activity || []).concat([{ t: Date.now(), msg: "Reembolso de " + brl(amount) + " enviado ao Mercado Pago" }]),
    });
  });

  /* 2. pede o estorno ao Mercado Pago */
  let r;
  try {
    r = await mp("POST", "/v1/payments/" + payId + "/refunds", { amount }, "rm-" + num + "-rf-" + requestId,
      methodPix ? { "X-Render-In-Process-Refunds": "true" } : null);
  } catch (e) {
    logger.error("Falha no estorno", { num, payId, status: e.status, body: e.body });
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const o = snap.data();
      const list = ((o.payment || {}).refunds || []).filter((x) => x.key !== requestId || x.done);
      tx.update(ref, {
        "payment.refunds": list,
        activity: (o.activity || []).concat([{ t: Date.now(), msg: "O Mercado Pago recusou o reembolso de " + brl(amount) }]),
      });
    });
    const cause = e.body && (e.body.message || (e.body.cause && e.body.cause[0] && e.body.cause[0].description));
    throw new HttpsError("aborted", "O Mercado Pago recusou o reembolso" + (cause ? ": " + cause : ". Veja o motivo na conta do Mercado Pago."));
  }

  /* 3. amarra o id e lança o que já estiver aprovado; o resto vem pelo webhook */
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const list = ((snap.data().payment || {}).refunds || []).map((x) => Object.assign({}, x));
    const k = list.find((x) => x.key === requestId);
    if (k && !k.id && !list.some((x) => x.id === String(r.id))) { k.id = String(r.id); tx.update(ref, { "payment.refunds": list }); }
  });
  try {
    await syncPayment(await mp("GET", "/v1/payments/" + payId));
  } catch (e) {
    logger.warn("Estorno criado; a baixa fica para o webhook", { num, msg: e.message });
  }
  return { status: r.status || "in_process" };
});

/* exportado só para testes locais */
exports._test = { fill, couponOk, r2 };
