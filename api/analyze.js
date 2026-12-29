import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

// Basit bellek içi rate-limit (aynı IP için dakikada max 8 yeni AI analizi)
const rateMap = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_NEW_AI = 8;

function slugifyFood(text, mode = "yemek") {
  const clean = text
    .toLowerCase()
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 80);

  return `${mode}:${clean}`;
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateMap.get(ip) || { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + RATE_WINDOW_MS;
  }
  entry.count += 1;
  rateMap.set(ip, entry);
  return entry.count <= RATE_MAX_NEW_AI;
}

async function analyzeWithGemini(query, mode) {
  const prompt = `
Sen bir beslenme ve gıda içerik analiz asistanısın.
Girdi türü: ${mode === "icindekiler" ? "Ambalajlı ürün içindekiler listesi" : "Yemek / porsiyon metni"}
Girdi: "${query}"

Kurallar:
- Eğer girdi anlamsızsa veya yenilebilir bir gıda/içecek değilse (ör. "tuğla", "asdasd") gecerli_yiyecek: false döndür.
- Kesin tıbbi teşhis veya "kesin zehirler" gibi mutlak ifadeler kullanma; tahmini bilgilendirme dili kullan.
- Çıktıyı SADECE geçerli bir JSON nesnesi olarak ver.

Şema:
{
  "gecerli_yiyecek": boolean,
  "yemek_adi": string,
  "kalori_kcal": number,
  "makro": {
    "karbonhidrat_g": number,
    "protein_g": number,
    "yag_g": number
  },
  "guven_seviyesi": "dusuk" | "orta" | "yuksek",
  "risk_uyarilari": string[],
  "hazirlama_notu": string
}
`.trim();

  const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json"
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API hatası (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error("Gemini boş yanıt döndürdü.");

  return JSON.parse(rawText);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Sadece POST desteklenir." });
  }

  try {
    const { query, mode = "yemek" } = req.body || {};
    const trimmed = String(query || "").trim();

    if (trimmed.length < 2 || trimmed.length > 500) {
      return res.status(400).json({ error: "2–500 karakter arasında bir ifade gir." });
    }

    const normalizedMode = mode === "icindekiler" ? "icindekiler" : "yemek";
    const slug = slugifyFood(trimmed, normalizedMode);

    // 1. Önce ortak havuzda (Supabase) ara
    const { data: cached, error: selectError } = await supabase
      .from("food_cache")
      .select("id, slug, raw_query, giris_turu, analysis, sorgu_sayisi")
      .eq("slug", slug)
      .maybeSingle();

    if (selectError) {
      throw new Error(`Cache okuma hatası: ${selectError.message}`);
    }

    if (cached) {
      const nextCount = (cached.sorgu_sayisi || 1) + 1;
      await supabase
        .from("food_cache")
        .update({ sorgu_sayisi: nextCount })
        .eq("id", cached.id);

      return res.status(200).json({
        source: "cache",
        slug,
        sorgu_sayisi: nextCount,
        analysis: cached.analysis
      });
    }

    // 2. Havuzda yoksa rate-limit kontrolü yap
    const ip =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      "unknown";

    if (!checkRateLimit(ip)) {
      return res.status(429).json({
        error: "Yeni analiz limiti anlık doldu. Biraz sonra tekrar dene."
      });
    }

    // 3. Gemini'den analiz al
    const analysis = await analyzeWithGemini(trimmed, normalizedMode);

    // 4. Geçerli gıda ise ortak havuza kaydet (çöp veriyi kaydetme)
    if (analysis && analysis.gecerli_yiyecek === true) {
      const { error: insertError } = await supabase
        .from("food_cache")
        .upsert(
          {
            slug,
            raw_query: trimmed,
            giris_turu: normalizedMode,
            analysis,
            sorgu_sayisi: 1
          },
          { onConflict: "slug", ignoreDuplicates: false }
        );

      if (insertError) {
        console.error("Cache yazma hatası:", insertError.message);
      }
    }

    return res.status(200).json({
      source: "ai",
      slug,
      sorgu_sayisi: 1,
      analysis
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      error: "Analiz sırasında bir hata oluştu.",
      detail: err.message
    });
  }
}
