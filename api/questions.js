import axios from "axios";
import { createClient } from "@supabase/supabase-js";
import { AuthError, getAuthenticatedContext } from "../lib/auth.js";
import {
  ReservationError,
  assertCanAct,
  clearReservation,
  getReservations,
  publicReservation,
  releaseQuestion,
  reserveQuestion,
} from "../lib/reservations.js";

async function refreshStoreToken(store, supabase) {
  const response = await axios.post(
    "https://api.mercadolibre.com/oauth/token",
    {
      grant_type: "refresh_token",
      client_id: process.env.MELI_APP_ID,
      client_secret: process.env.MELI_CLIENT_SECRET,
      refresh_token: store.refresh_token,
    },
  );

  const newData = response.data;

  const { error: updateError } = await supabase
    .from("stores")
    .update({
      access_token: newData.access_token,
      refresh_token: newData.refresh_token,
    })
    .eq("id", store.id);

  if (updateError) {
    throw new Error(
      `Erro ao atualizar o token da loja: ${updateError.message}`,
    );
  }

  return {
    ...store,
    access_token: newData.access_token,
    refresh_token: newData.refresh_token,
  };
}

// Tempo médio de resposta (minutos) que o Mercado Livre calcula para
// cada conta: últimos 14 dias, atualizado 1x por dia.
async function fetchResponseTime(store, supabase) {
  const url = `https://api.mercadolibre.com/users/${store.seller_id}/questions/response_time`;
  const get = (token) =>
    axios.get(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 });

  let response;
  try {
    response = await get(store.access_token);
  } catch (error) {
    const status = error.response?.status;
    const data = error.response?.data;
    if (status === 404) return { empty: true };
    const expired =
      status === 401 ||
      data?.message === "invalid_token" ||
      data?.error === "invalid_token";
    if (!expired) throw error;
    const fresh = await refreshStoreToken(store, supabase);
    try {
      response = await get(fresh.access_token);
    } catch (e) {
      if (e.response?.status === 404) return { empty: true };
      throw e;
    }
  }

  const d = response.data || {};
  const pick = (k) =>
    d[k]
      ? {
          minutes: d[k].response_time ?? null,
          sales_percent_increase: d[k].sales_percent_increase ?? null,
        }
      : null;

  return {
    total: d.total?.response_time ?? null,
    weekdays_working_hours: pick("weekdays_working_hours"),
    weekdays_extra_hours: pick("weekdays_extra_hours"),
    weekend: pick("weekend"),
  };
}

// ==========================================
// RESUMO: recebidas e respondidas por período
// ==========================================
const TZ_SP = "America/Sao_Paulo";

function spDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ_SP }).format(d);
}

// Início de hoje, da semana (segunda) e do mês, no horário de Brasília (UTC-3)
function periodStarts(now = new Date()) {
  const today = spDate(now);
  const [y, m, d] = today.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = domingo
  const back = (weekday + 6) % 7; // dias desde segunda
  const monday = new Date(Date.UTC(y, m - 1, d - back));
  const at = (yy, mm, dd) => new Date(Date.UTC(yy, mm - 1, dd, 3)).getTime();
  return {
    today: at(y, m, d),
    week: at(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate()),
    month: at(y, m, 1),
  };
}

const PERIOD_KEYS = ["today", "week", "month"];
const emptyCounts = () => ({ today: 0, week: 0, month: 0 });

// Repete a chamada ao Mercado Livre quando ele falha por instantes
// (limite de requisições, erro 5xx ou demora). Sem isso, uma falha
// momentânea fazia perguntas sumirem da lista.
const ML_RETRY_STATUS = [408, 425, 429, 500, 502, 503, 504];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mlGet(url, accessToken, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await axios.get(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 9000,
      });
    } catch (error) {
      const status = error.response?.status;
      const retry = !status || ML_RETRY_STATUS.includes(status);
      if (!retry || attempt >= tries) throw error;
      await sleep(status === 429 ? 800 * attempt : 300 * attempt);
    }
  }
}

async function mlGetWithRefresh(store, supabase, url) {
  try {
    return await mlGet(url, store.access_token);
  } catch (error) {
    const status = error.response?.status;
    const data = error.response?.data;
    const expired =
      status === 401 || data?.message === "invalid_token" || data?.error === "invalid_token";
    if (!expired) throw error;
    const fresh = await refreshStoreToken(store, supabase);
    store.access_token = fresh.access_token;
    store.refresh_token = fresh.refresh_token;
    return await mlGet(url, fresh.access_token);
  }
}

// Todas as perguntas sem resposta da loja, da mais nova para a mais
// antiga, página por página (antes vinha só a primeira página).
async function fetchUnansweredQuestions(store, supabase, since) {
  const LIMIT = 50;
  const MAX = 1000;
  const all = [];
  for (let offset = 0; offset < MAX; offset += LIMIT) {
    const url =
      `https://api.mercadolibre.com/questions/search?seller_id=${store.seller_id}` +
      `&status=UNANSWERED&sort_fields=date_created&sort_types=DESC&limit=${LIMIT}&offset=${offset}`;
    const response = await mlGetWithRefresh(store, supabase, url);
    const list = response.data?.questions || [];
    all.push(...list);
    const total = Number(response.data?.total ?? response.data?.paging?.total ?? 0);
    const oldest = list[list.length - 1];
    const reachedSince =
      since && oldest?.date_created && new Date(oldest.date_created) < since;
    if (list.length < LIMIT || reachedSince || (total && offset + LIMIT >= total)) break;
  }
  // Sem duplicadas (a lista pode mudar enquanto pagina)
  const seen = new Set();
  return all.filter((q) => {
    const id = String(q.id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// Executa fn em cada item, poucos por vez, mantendo a ordem
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Percorre as perguntas da loja (mais novas primeiro) até o início do mês
async function countStoreQuestions(store, supabase, starts) {
  const received = emptyCounts();
  const answered = emptyCounts();
  const LIMIT = 50;
  const MAX_PAGES = 30; // até 1.500 perguntas no mês por loja
  let truncated = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url =
      `https://api.mercadolibre.com/questions/search?seller_id=${store.seller_id}` +
      `&sort_fields=date_created&sort_types=DESC&limit=${LIMIT}&offset=${page * LIMIT}&api_version=4`;
    const { data } = await mlGetWithRefresh(store, supabase, url);
    const list = data?.questions || [];
    let reachedOld = false;

    for (const q of list) {
      const t = new Date(q.date_created).getTime();
      if (!t || t < starts.month) {
        reachedOld = true;
        continue;
      }
      for (const k of PERIOD_KEYS) {
        if (t >= starts[k]) {
          received[k]++;
          if (q.status === "ANSWERED") answered[k]++;
        }
      }
    }

    if (reachedOld || list.length < LIMIT) return { received, answered, truncated };
    if (page === MAX_PAGES - 1) truncated = true;
  }
  return { received, answered, truncated };
}

async function handleOverview(res, supabase, companyId) {
  const starts = periodStarts();

  const { data: stores, error } = await supabase
    .from("stores")
    .select("id, name, platform, seller_id, access_token, refresh_token")
    .eq("company_id", companyId)
    .eq("platform", "mercadolivre");

  if (error) {
    return res.status(500).json({ success: false, error: "Erro ao carregar as lojas" });
  }

  // Respostas dadas pelo Chati (answer_logs), por loja e no total
  const { data: logs } = await supabase
    .from("answer_logs")
    .select("store_id, created_at")
    .eq("company_id", companyId)
    .gte("created_at", new Date(starts.month).toISOString())
    .limit(50000);

  const chatiByStore = new Map();
  const chatiTotal = emptyCounts();
  (logs || []).forEach((l) => {
    const t = new Date(l.created_at).getTime();
    const c = chatiByStore.get(String(l.store_id)) || emptyCounts();
    for (const k of PERIOD_KEYS) {
      if (t >= starts[k]) {
        c[k]++;
        chatiTotal[k]++;
      }
    }
    chatiByStore.set(String(l.store_id), c);
  });

  const perStore = await Promise.all(
    (stores || [])
      .filter((s) => s.seller_id)
      .map(async (store) => {
        try {
          const counts = await countStoreQuestions(store, supabase, starts);
          return {
            store_id: store.id,
            store_name: store.name,
            ...counts,
            chati: chatiByStore.get(String(store.id)) || emptyCounts(),
          };
        } catch (e) {
          console.error(`Resumo (${store.name}):`, e.response?.data || e.message);
          return {
            store_id: store.id,
            store_name: store.name,
            error: true,
            chati: chatiByStore.get(String(store.id)) || emptyCounts(),
          };
        }
      }),
  );

  const totals = { received: emptyCounts(), answered: emptyCounts(), chati: chatiTotal };
  perStore.forEach((s) => {
    if (s.error) return;
    for (const k of PERIOD_KEYS) {
      totals.received[k] += s.received[k];
      totals.answered[k] += s.answered[k];
    }
  });

  res.setHeader("Cache-Control", "private, max-age=120");
  return res.status(200).json({
    success: true,
    starts: Object.fromEntries(PERIOD_KEYS.map((k) => [k, new Date(starts[k]).toISOString()])),
    totals,
    stores: perStore,
    partial: perStore.some((s) => s.error || s.truncated),
  });
}

async function handleResponseTimes(res, supabase, companyId) {
  const { data: stores, error } = await supabase
    .from("stores")
    .select("id, name, platform, seller_id, access_token, refresh_token")
    .eq("company_id", companyId)
    .eq("platform", "mercadolivre");

  if (error) {
    return res.status(500).json({ success: false, error: "Erro ao carregar as lojas" });
  }

  const mlStores = (stores || []).filter((s) => s.seller_id);

  const result = await Promise.all(
    mlStores.map(async (store) => {
      try {
        const times = await fetchResponseTime(store, supabase);
        return { store_id: store.id, store_name: store.name, ...times };
      } catch (e) {
        console.error(`Tempo de resposta (${store.name}):`, e.response?.data || e.message);
        return { store_id: store.id, store_name: store.name, error: true };
      }
    }),
  );

  res.setHeader("Cache-Control", "private, max-age=600");
  return res.status(200).json({ success: true, stores: result });
}

async function getProductData(itemId, accessToken) {
  try {
    const response = await mlGet(`https://api.mercadolibre.com/items/${itemId}`, accessToken);

    const item = response.data;

    const sku =
      item.seller_custom_field ||
      item.attributes?.find((attr) => attr.id === "SELLER_SKU")?.value_name ||
      item.attributes?.find((attr) => attr.id === "SKU")?.value_name ||
      item.variations?.[0]?.seller_custom_field ||
      item.variations?.[0]?.attributes?.find(
        (attr) => attr.id === "SELLER_SKU",
      )?.value_name ||
      null;

return {
  title: item.title || itemId,
  sku,
  thumbnail: item.thumbnail
    ? item.thumbnail.replace(/^http:\/\//i, "https://")
    : null,
  permalink: item.permalink || null,
  available_quantity: item.available_quantity || 0,
  price: item.price || null,
  status: item.status || null,
};

  } catch (error) {
    console.error(
      `Erro ao carregar produto ${itemId}:`,
      error.response?.data || error.message,
    );

        return {
        title: itemId,
        sku: null,
        thumbnail: null,
        permalink: null,
        available_quantity: 0,
        price: null,
        status: null,
        };

  }
}

async function getCustomerData(userId, accessToken) {
  try {
    if (!userId) {
      return {
        name: "Cliente",
        nickname: null,
      };
    }

    const response = await mlGet(`https://api.mercadolibre.com/users/${userId}`, accessToken);

    const user = response.data;

    return {
      name: user.first_name || "Cliente",
      nickname: user.nickname || null,
    };
  } catch (error) {
    console.error(
      `Erro ao carregar cliente ${userId}:`,
      error.response?.data || error.message,
    );

    return {
      name: "Cliente",
      nickname: null,
    };
  }
}

async function getPreviousQuestions(store, question, supabase) {
  try {
    const buyerId = question.from?.id;

    if (!question.item_id || !buyerId) {
      return [];
    }

    const response = await mlGet(
      `https://api.mercadolibre.com/questions/search?seller_id=${store.seller_id}&item_id=${question.item_id}&limit=50`,
      store.access_token,
    );

    const allQuestions = response.data.questions || [];

    const previousQuestions = allQuestions
      .filter(
        (previousQuestion) =>
          String(previousQuestion.id) !== String(question.id),
      )
      .filter(
        (previousQuestion) =>
          String(previousQuestion.from?.id) === String(buyerId),
      )
      .sort(
        (a, b) =>
          new Date(b.date_created).getTime() -
          new Date(a.date_created).getTime(),
      );

    if (previousQuestions.length === 0) {
      return [];
    }

    const previousQuestionIds = previousQuestions.map((previousQuestion) =>
      String(previousQuestion.id),
    );

    const { data: previousLogs, error: previousLogsError } = await supabase
      .from("answer_logs")
      .select("question_id, user_name, user_email, created_at")
      .eq("store_id", store.id)
      .in("question_id", previousQuestionIds)
      .order("created_at", { ascending: false });

    if (previousLogsError) {
      console.error(
        `Erro ao buscar responsáveis das perguntas anteriores da loja ${store.name}:`,
        previousLogsError,
      );
    }

    const previousLogsMap = {};

    (previousLogs || []).forEach((log) => {
      const questionId = String(log.question_id);

      // A consulta já vem da resposta mais recente para a mais antiga.
      if (!previousLogsMap[questionId]) {
        previousLogsMap[questionId] = log;
      }
    });

    return previousQuestions.map((previousQuestion) => {
      const previousLog =
        previousLogsMap[String(previousQuestion.id)] || null;

      return {
        id: previousQuestion.id,
        text: previousQuestion.text,
        status: previousQuestion.status,
        date_created: previousQuestion.date_created,
        answer: previousQuestion.answer?.text || null,
        answer_date_created:
          previousLog?.created_at ||
          previousQuestion.answer?.date_created ||
          null,
        user_name: previousLog?.user_name || null,
        user_email: previousLog?.user_email || null,
      };
    });
  } catch (error) {
    console.error(
      "Erro ao carregar perguntas anteriores:",
      error.response?.data || error.message,
    );

    return [];
  }
}

async function getQuestionStatus(
  questionId,
  accessToken,
) {
  try {
    const response = await mlGet(
      `https://api.mercadolibre.com/questions/${questionId}`,
      accessToken,
    );

    return { data: response.data };
  } catch (error) {
    const status = error.response?.status;
    console.error(
      `Erro ao validar pergunta ${questionId}:`,
      status,
      error.response?.data || error.message,
    );

    // Só some da lista se o Mercado Livre disser que ela não existe.
    // Qualquer outra falha: mantém a pergunta (melhor sobrar do que faltar).
    return status === 404 ? { notFound: true } : { failed: true };
  }
}

export default async function handler(req, res) {
  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.CHATI_SUPABASE_SECRET_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    // A empresa nunca é confiada a partir do navegador.
    // Ela é derivada exclusivamente do usuário autenticado.
    const { companyId, profile } = await getAuthenticatedContext(req, supabase);

    // ==========================================
    // TEMPO DE RESPOSTA DE CADA LOJA (Mercado Livre)
    // ==========================================
    if (req.method === "GET" && req.query.action === "response_times") {
      return await handleResponseTimes(res, supabase, companyId);
    }

    // Perguntas recebidas e respondidas (hoje, semana, mês) por loja
    if (req.method === "GET" && req.query.action === "overview") {
      return await handleOverview(res, supabase, companyId);
    }

 // ==========================================
// AÇÕES DE PERGUNTAS
// ==========================================
if (req.method === "POST") {
  const {
    action,
    question_id,
    buyer_id,
    store_id,
  } = req.body || {};

  // ========================================
  // RESERVAR / LIBERAR RESPOSTA
  // ========================================
  if (action === "reserve" || action === "unreserve") {
    if (!question_id) {
      return res.status(400).json({
        success: false,
        error: "question_id é obrigatório",
      });
    }

    if (action === "reserve") {
      const reservation = await reserveQuestion(
        supabase,
        companyId,
        question_id,
        profile,
      );
      return res.status(200).json({ success: true, reservation });
    }

    await releaseQuestion(supabase, companyId, question_id, profile);
    return res.status(200).json({ success: true, reservation: null });
  }

  // Nenhuma ação na pergunta se outra pessoa reservou
  await assertCanAct(supabase, companyId, question_id, profile);

  // ========================================
  // BLOQUEAR COMPRADOR
  // ========================================
  if (action === "block_buyer") {
    if (!buyer_id || !store_id) {
      return res.status(400).json({
        success: false,
        error:
          "buyer_id e store_id são obrigatórios",
      });
    }

    const {
      data: store,
      error: storeError,
    } = await supabase
      .from("stores")
      .select("*")
      .eq("id", store_id)
      .eq("company_id", companyId)
      .single();

    if (storeError || !store) {
      return res.status(404).json({
        success: false,
        error: "Loja não encontrada",
      });
    }

    let activeStore = store;

    try {
      await axios.post(
        `https://api.mercadolibre.com/users/${activeStore.seller_id}/questions_blacklist`,
        {
          user_id: Number(buyer_id),
        },
        {
          headers: {
            Authorization:
              `Bearer ${activeStore.access_token}`,
            "Content-Type": "application/json",
          },
        },
      );
    } catch (blockError) {
      const errorData =
        blockError.response?.data;

      const status =
        blockError.response?.status;

      const tokenExpired =
        errorData?.message === "invalid_token" ||
        errorData?.error === "invalid_token" ||
        status === 401;

      if (!tokenExpired) {
        throw blockError;
      }

      activeStore =
        await refreshStoreToken(
          store,
          supabase,
        );

      await axios.post(
        `https://api.mercadolibre.com/users/${activeStore.seller_id}/questions_blacklist`,
        {
          user_id: Number(buyer_id),
        },
        {
          headers: {
            Authorization:
              `Bearer ${activeStore.access_token}`,
            "Content-Type": "application/json",
          },
        },
      );
    }

    return res.status(200).json({
      success: true,
      message:
        "Comprador bloqueado para novas perguntas.",
    });
  }

  // ========================================
  // REMOVER DAS PENDENTES DO CHATI
  // ========================================
  if (!question_id) {
    return res.status(400).json({
      success: false,
      error:
        "question_id é obrigatório",
    });
  }

  const { error: hideError } =
    await supabase
      .from("hidden_questions")
      .upsert(
        {
          question_id:
            String(question_id),

          company_id:
            String(companyId),
        },
        {
          onConflict:
            "company_id,question_id",
        },
      );

  if (hideError) {
    console.error(
      "Erro ao remover pergunta:",
      hideError,
    );

    return res.status(500).json({
      success: false,
      error:
        hideError.message,
    });
  }

  await clearReservation(supabase, companyId, question_id);

  return res.status(200).json({
    success: true,
    message:
      "Pergunta removida das pendentes.",
  });
}

// ==========================================
// EXCLUIR PERGUNTA NO MERCADO LIVRE
// ==========================================
if (req.method === "DELETE") {
  const {
    question_id,
    store_id,
  } = req.body || {};

  if (
    !question_id ||
    !store_id
  ) {
    return res.status(400).json({
      success: false,
      error:
        "question_id e store_id são obrigatórios",
    });
  }

  await assertCanAct(supabase, companyId, question_id, profile);

  const {
    data: store,
    error: storeError,
  } = await supabase
    .from("stores")
    .select("*")
    .eq("id", store_id)
    .eq("company_id", companyId)
    .single();

  if (storeError || !store) {
    return res.status(404).json({
      success: false,
      error:
        "Loja não encontrada",
    });
  }

  let activeStore = store;

  try {
    await axios.delete(
      `https://api.mercadolibre.com/questions/${question_id}`,
      {
        headers: {
          Authorization:
            `Bearer ${activeStore.access_token}`,
        },
      },
    );

  } catch (deleteError) {
    const errorData =
      deleteError.response?.data;

    const status =
      deleteError.response?.status;

    const tokenExpired =
      errorData?.message === "invalid_token" ||
      errorData?.error === "invalid_token" ||
      status === 401;

    if (!tokenExpired) {
      throw deleteError;
    }

    activeStore =
      await refreshStoreToken(
        store,
        supabase,
      );

    await axios.delete(
      `https://api.mercadolibre.com/questions/${question_id}`,
      {
        headers: {
          Authorization:
            `Bearer ${activeStore.access_token}`,
        },
      },
    );
  }

  // Também evita que ela reapareça no Chati
  await supabase
    .from("hidden_questions")
    .upsert(
      {
        question_id:
          String(question_id),

        company_id:
          String(companyId),
      },
      {
        onConflict:
          "company_id,question_id",
      },
    );

  await clearReservation(supabase, companyId, question_id);

  return res.status(200).json({
    success: true,
    message:
      "Pergunta excluída com sucesso.",
  });
}


    // ==========================================
    // LISTAR PERGUNTAS
    // ==========================================
    if (req.method !== "GET") {
      return res.status(405).json({
        success: false,
        error: "Método não permitido",
      });
    }
const {
      data: company,
      error: companyError,
    } = await supabase
      .from("companies")
      .select("id, questions_since")
      .eq("id", companyId)
      .maybeSingle();

    if (companyError) {
      return res.status(500).json({
        success: false,
        error: companyError.message,
      });
    }

    if (!company) {
      return res.status(404).json({
        success: false,
        error: "Empresa não encontrada",
      });
    }

    const questionsSince = company.questions_since
      ? new Date(company.questions_since)
      : null;

    const { data: stores, error: storesError } = await supabase
      .from("stores")
      .select("*")
      .eq("platform", "mercadolivre")
      .eq("company_id", companyId);

    if (storesError) {
      return res.status(500).json({
        success: false,
        error: storesError.message,
      });
    }

    if (!stores || stores.length === 0) {
      return res.status(200).json({
        success: true,
        total: 0,
        questions: [],
        stores: 0,
        message: "Nenhuma loja do Mercado Livre integrada nesta empresa.",
      });
    }

    const {
  data: hiddenQuestions,
  error: hiddenQuestionsError,
} = await supabase
  .from("hidden_questions")
  .select("question_id")
  .eq("company_id", String(companyId));

if (hiddenQuestionsError) {
  console.error(
    "Erro ao carregar perguntas removidas:",
    hiddenQuestionsError,
  );
}

const reservations = await getReservations(
  supabase,
  companyId,
);

const hiddenQuestionIds = new Set(
  (hiddenQuestions || []).map((item) =>
    String(item.question_id),
  ),
);

    const allQuestions = [];
    const storeErrors = [];

    const buildQuestion = async (store, question) => {
      const [statusResult, productData, customerData, previousQuestions] =
        await Promise.all([
          getQuestionStatus(question.id, store.access_token),
          getProductData(question.item_id, store.access_token),
          getCustomerData(question.from?.id, store.access_token),
          getPreviousQuestions(store, question, supabase),
        ]);

      // Pergunta não existe mais no Mercado Livre
      if (statusResult.notFound) return null;

      // Se a conferência falhou, vale o que veio da busca (que já é "sem resposta")
      const liveQuestion = statusResult.data || question;

      // Não está mais realmente pendente
      if (String(liveQuestion.status || "UNANSWERED").toUpperCase() !== "UNANSWERED") {
        return null;
      }

      // Pergunta removida da publicação
      if (liveQuestion.deleted_from_listing === true) return null;

      // Pergunta bloqueada / retida
      if (liveQuestion.hold === true) return null;

      const productStatus = productData.status;
      const canAnswer = productStatus !== "closed" && productStatus !== "paused";
      const unavailableReason =
        productStatus === "closed"
          ? "O produto foi vendido ou o estoque acabou, e o anúncio foi encerrado."
          : productStatus === "paused"
            ? "O produto foi vendido ou o estoque acabou, por isso o anúncio está pausado."
            : null;

      return {
        ...question,

        status: "UNANSWERED",
        hold: false,
        deleted_from_listing: false,

        store_name: store.name,
        store_id: store.id,

        product_title: productData.title,
        product_sku: productData.sku,
        product_thumbnail: productData.thumbnail,
        product_link: productData.permalink,
        product_quantity: productData.available_quantity,
        product_price: productData.price,

        product_status: productStatus,
        can_answer: canAnswer,
        unavailable_reason: unavailableReason,

        client_name: customerData.name,
        client_nickname: customerData.nickname,

        previous_questions: previousQuestions,

        reservation: publicReservation(
          reservations.get(String(question.id)),
          profile,
        ),
      };
    };

    // Lojas em paralelo; dentro de cada loja, algumas perguntas por vez
    await Promise.all(
      stores.map(async (store) => {
        try {
          const questions = (
            await fetchUnansweredQuestions(store, supabase, questionsSince)
          ).filter((question) => {
            if (hiddenQuestionIds.has(String(question.id))) return false;
            // Se o Superadmin definiu um marco de início,
            // ignora perguntas criadas antes dele.
            if (
              questionsSince &&
              question.date_created &&
              new Date(question.date_created) < questionsSince
            ) {
              return false;
            }
            return true;
          });

          const built = await mapLimit(questions, 5, async (question) => {
            try {
              return await buildQuestion(store, question);
            } catch (questionError) {
              console.error(
                `Erro ao montar pergunta ${question.id} da loja ${store.name}:`,
                questionError.response?.data || questionError.message,
              );
              // Nunca esconder uma pergunta pendente por erro nosso
              return {
                ...question,
                status: "UNANSWERED",
                hold: false,
                deleted_from_listing: false,
                store_name: store.name,
                store_id: store.id,
                product_title: question.item_id,
                can_answer: true,
                previous_questions: [],
                reservation: publicReservation(
                  reservations.get(String(question.id)),
                  profile,
                ),
              };
            }
          });

          allQuestions.push(...built.filter(Boolean));
        } catch (storeError) {
          console.error(
            `Erro na loja ${store.name}:`,
            storeError.response?.data || storeError.message,
          );
          const status = storeError.response?.status;
          const data = storeError.response?.data;
          const authProblem =
            status === 401 ||
            status === 403 ||
            data?.error === "invalid_grant" ||
            data?.message === "invalid_token";
          storeErrors.push({
            store_id: store.id,
            store_name: store.name,
            reason: authProblem ? "auth" : "temporary",
          });
        }
      }),
    );

    allQuestions.sort(
      (x, y) => new Date(x.date_created || 0) - new Date(y.date_created || 0),
    );

    return res.status(200).json({
      success: true,
      total: allQuestions.length,
      questions: allQuestions,
      store_errors: storeErrors,
      questions_since: company.questions_since || null,
    });
  } catch (error) {
    console.error(
      "Erro em /api/questions:",
      error.response?.data || error,
    );

    if (error instanceof ReservationError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        error: error.message,
        message: error.message,
        reservation: error.reservation,
      });
    }

    const statusCode =
      error instanceof AuthError
        ? error.statusCode
        : 500;

    return res.status(statusCode).json({
      success: false,
      error: error.response?.data || error.message || "Erro interno",
    });
  }
}