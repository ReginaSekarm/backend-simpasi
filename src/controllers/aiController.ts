import { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import { BabyModel } from '../models/babyModel.js';
import { AiModel } from '../models/aiModel.js';

dotenv.config({ override: true });

const NO_ALLERGY_WORDS = ['tidak ada', 'tidak', '-', 'none', 'nihil'];

// ---------- Batas waktu (harus lebih kecil dari timeout HTTP di Flutter) ----------
// Total satu request maksimal 50 detik, satu panggilan model maksimal 20 detik.
// Di Flutter, receiveTimeout untuk endpoint AI sebaiknya >= 70 detik.
const TOTAL_BUDGET_MS = 50_000;
const PER_CALL_TIMEOUT_MS = 20_000;
const MIN_CALL_WINDOW_MS = 3_000;

const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`503 timeout ${label} setelah ${ms}ms`)), ms);
        promise.then(
            (v) => {
                clearTimeout(timer);
                resolve(v);
            },
            (e) => {
                clearTimeout(timer);
                reject(e);
            }
        );
    });

const calculateAgeInMonths = (birthDate: any, fallbackAgeMonths?: any): number => {
    if (typeof fallbackAgeMonths === 'number' && !Number.isNaN(fallbackAgeMonths)) {
        return Math.max(0, fallbackAgeMonths);
    }
    if (fallbackAgeMonths !== undefined && fallbackAgeMonths !== null && String(fallbackAgeMonths).trim() !== '') {
        const parsed = Number(fallbackAgeMonths);
        if (!Number.isNaN(parsed)) return Math.max(0, parsed);
    }

    if (!birthDate) return 0;

    let birth: Date | null = null;
    if (birthDate instanceof Date) {
        birth = birthDate;
    } else {
        const str = String(birthDate).trim();
        const dmyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
        if (dmyMatch) {
            const day = Number(dmyMatch[1]);
            const month = Number(dmyMatch[2]) - 1;
            const year = Number(dmyMatch[3]);
            birth = new Date(year, month, day);
        } else {
            const isoOrOther = new Date(str);
            if (!Number.isNaN(isoOrOther.getTime())) {
                birth = isoOrOther;
            }
        }
    }

    if (!birth || Number.isNaN(birth.getTime())) return 0;

    const now = new Date();
    let months = (now.getFullYear() - birth.getFullYear()) * 12;
    months += now.getMonth() - birth.getMonth();
    if (now.getDate() < birth.getDate()) {
        months -= 1;
    }
    return Math.max(0, months);
};

// user hanya boleh memakai data anaknya sendiri (kader boleh semua)
const canUseBaby = async (userId: number, role: string, babyId: number): Promise<boolean> => {
    if (role === 'kader') return true;
    const babies = (await BabyModel.getAllByUser(userId)) as any[];
    return babies.some((b) => Number(b.id) === Number(babyId));
};

const isOverloadedError = (err: any): boolean => {
    const msg = String(err?.message || '').toLowerCase();
    return (
        err?.status === 503 ||
        err?.status === 429 ||
        err?.status === 404 ||
        msg.includes('503') ||
        msg.includes('429') ||
        msg.includes('404') ||
        msg.includes('not found') ||
        msg.includes('not supported') ||
        msg.includes('unavailable') ||
        msg.includes('resource_exhausted') ||
        msg.includes('high demand') ||
        msg.includes('timeout') ||
        msg.includes('respons ai kosong')
    );
};

// "Udang, Telur" -> ['udang', 'telur']
const parseAllergens = (allergyText: string): string[] =>
    allergyText
        .split(/[,;/\n]+/)
        .map((a) => a.trim().toLowerCase())
        .filter((a) => a !== '' && !NO_ALLERGY_WORDS.includes(a));

// "tahu & telur, ayam dan wortel" -> ['tahu', 'telur', 'ayam', 'wortel']
const parseIngredientList = (raw: string): string[] => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const part of raw.split(/[,;\n&+]+|\s+dan\s+/i)) {
        const item = part.trim().replace(/\s+/g, ' ');
        const key = item.toLowerCase();
        if (item === '' || seen.has(key)) continue;
        seen.add(key);
        result.push(item);
    }
    return result;
};

type ExcludedIngredient = { name: string; reason: string };

// buang bahan yang mengandung alergen atau tidak aman untuk usia anak
const filterIngredients = (
    items: string[],
    allergens: string[],
    ageMonths: number
): { usable: string[]; excluded: ExcludedIngredient[] } => {
    const usable: string[] = [];
    const excluded: ExcludedIngredient[] = [];

    for (const item of items) {
        const lower = item.toLowerCase();

        const hitAllergen = allergens.some(
            (a) => lower.includes(a) || (lower.length >= 3 && a.includes(lower))
        );
        if (hitAllergen) {
            excluded.push({ name: item, reason: 'sesuai data alergi anak' });
            continue;
        }

        if (ageMonths < 12 && /\bmadu\b/.test(lower)) {
            excluded.push({ name: item, reason: 'madu tidak aman untuk bayi di bawah 12 bulan' });
            continue;
        }

        usable.push(item);
    }

    return { usable, excluded };
};

// ---------- Validasi hasil AI (tanpa template, hanya memeriksa) ----------

const SAFE_CONTEXT = /(tanpa|tidak|bebas|hindari|jangan|dilarang)/i;

// ambil hanya blok "Bahan-bahan" dari tiap resep
const extractIngredientBlocks = (text: string): string[] => {
    const blocks: string[] = [];
    const re = /Bahan-bahan:?([\s\S]*?)Cara Membuat/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) blocks.push(m[1] ?? '');
    return blocks;
};

// return null jika valid, atau alasan penolakan
const validateRecommendation = (
    text: string,
    ingredients: string[],
    allergens: string[],
    ageMonths: number
): string | null => {
    const lower = text.toLowerCase();

    const menuCount = (text.match(/Nama Menu:/gi) || []).length;
    if (menuCount !== 2) return `jumlah resep ${menuCount}, seharusnya tepat 2`;

    const blocks = extractIngredientBlocks(text);
    if (blocks.length !== 2) return 'format Bahan-bahan / Cara Membuat tidak lengkap';

    // tiap resep harus memuat semua bahan ibu
    for (const [i, block] of blocks.entries()) {
        const b = block.toLowerCase();
        const missing = ingredients.filter((ing) => !b.includes(ing.toLowerCase()));
        if (missing.length) return `resep ${i + 1} tidak memuat bahan: ${missing.join(', ')}`;
    }

    // tidak boleh ada alergen di daftar bahan (kalimat "bebas/tanpa X" diabaikan)
    for (const block of blocks) {
        const lines = block.split('\n').filter((l) => !SAFE_CONTEXT.test(l));
        const hit = allergens.find((a) => lines.some((l) => l.toLowerCase().includes(a)));
        if (hit) return `mengandung alergen: ${hit}`;
    }

    // bayi < 12 bulan: tidak boleh ada gula/garam/madu/penyedap di daftar bahan
    if (ageMonths < 12) {
        for (const block of blocks) {
            const bad = block
                .split('\n')
                .filter((l) => !SAFE_CONTEXT.test(l))
                .find((l) => /\b(gula|garam|madu|penyedap|kecap|saus)\b/i.test(l));
            if (bad) return `bahan tidak aman untuk usia ${ageMonths} bulan: ${bad.trim()}`;
        }
    }

    // tips tidak boleh sama persis
    const tips = [...lower.matchAll(/tips penting:?([\s\S]*?)(?=nama menu:|$)/g)].map((t) => (t[1] ?? '').trim());
    if (tips.length === 2 && tips[0] === tips[1]) return 'Tips Penting kedua resep sama';

    return null;
};

export const recommendMenu = async (req: Request, res: Response): Promise<void> => {
    const userId = res.locals.userId;
    const role = res.locals.role;
    const { babyId, allergies } = req.body;
    const rawConversationId = req.body.conversationId ?? req.body.conversation_id;
    const hasConversationId =
        rawConversationId !== undefined &&
        rawConversationId !== null &&
        String(rawConversationId).trim() !== '';
    const availableIngredients = String(req.body.availableIngredients ?? '').trim();

    if (!userId) {
        res.status(401).json({ success: false, message: 'Sesi pengguna tidak valid. Silakan login ulang.' });
        return;
    }

    if (!babyId || Number.isNaN(Number(babyId))) {
        res.status(400).json({ success: false, message: 'babyId wajib diisi dan berupa angka!' });
        return;
    }

    if (availableIngredients === '') {
        res.status(400).json({ success: false, message: 'Bahan di rumah wajib diisi!' });
        return;
    }

    if (hasConversationId && Number.isNaN(Number(rawConversationId))) {
        res.status(400).json({ success: false, message: 'conversationId harus berupa angka!' });
        return;
    }

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
        console.error('GEMINI_API_KEY belum terisi di environment / .env');
        res.status(500).json({ success: false, message: 'Konfigurasi GEMINI_API_KEY belum tersedia di server.' });
        return;
    }

    try {
        const baby = await BabyModel.getById(Number(babyId));
        if (!baby) {
            res.status(404).json({ success: false, message: 'Data anak tidak ditemukan!' });
            return;
        }

        if (!(await canUseBaby(userId, role, baby.id))) {
            res.status(403).json({ success: false, message: 'Anda hanya bisa memakai data anak milik sendiri!' });
            return;
        }

        // lanjutkan obrolan yang sudah ada (kalau tidak dikirim, obrolan baru dibuat setelah AI berhasil menjawab)
        let conversationId: number | undefined;
        if (hasConversationId) {
            const conversation = await AiModel.getConversationById(Number(rawConversationId));
            if (!conversation || Number(conversation.user_id) !== Number(userId)) {
                res.status(404).json({ success: false, message: 'Obrolan tidak ditemukan!' });
                return;
            }
            if (conversation.baby_id !== null && Number(conversation.baby_id) !== Number(baby.id)) {
                res.status(400).json({ success: false, message: 'Obrolan ini milik data anak yang berbeda!' });
                return;
            }
            conversationId = Number(conversation.id);
        }

        if (typeof allergies === 'string') {
            await BabyModel.updateAllergies(baby.id, allergies.trim());
        }

        const allergyText = typeof allergies === 'string' ? allergies.trim() : '';
        const ageMonths = calculateAgeInMonths(baby.birth_date, baby.age_months);
        const rawCondition = await AiModel.getLatestConditionByBaby(baby.id);
        const conditionStatus = rawCondition || baby.condition_note || 'Belum ada data pemeriksaan';

        // Pisahkan bahan yang dimasukkan, buang yang tidak aman (alergi / usia)
        const allergens = parseAllergens(allergyText);
        const enteredIngredients = parseIngredientList(availableIngredients);
        const { usable: usableIngredients, excluded: excludedIngredients } = filterIngredients(
            enteredIngredients,
            allergens,
            ageMonths
        );

        if (usableIngredients.length === 0) {
            const reasons = excludedIngredients.map((e) => `${e.name} (${e.reason})`).join(', ');
            res.status(400).json({
                success: false,
                message: `Bahan yang dimasukkan tidak bisa dipakai: ${reasons}. Coba masukkan bahan lain.`,
            });
            return;
        }

        const ingredientListText = usableIngredients.join(', ');

        const systemInstruction = `
Kamu adalah ahli gizi anak dan spesialis MPASI sesuai pedoman Kemenkes RI (Buku KIA).
Buat 2 resep MPASI ORIGINAL yang kamu susun sendiri untuk anak tertentu, dan SAJIKAN SECARA TERPISAH sebagai 2 blok menu yang berdiri sendiri (Menu 1 dan Menu 2). Jangan menggabungkan atau mencampur langkah/bahan dua resep menjadi satu. Jangan memakai kalimat baku/template yang diulang-ulang.

ATURAN BAHAN (WAJIB):
1. SETIAP resep harus memakai SEMUA bahan yang dimiliki ibu sebagai bahan utama. Jangan menambah, mengganti, atau menghilangkan bahan utama.
2. Bahan pelengkap yang boleh: air matang, kaldu tanpa garam dari bahan yang sama, ASI/sufor, dan minyak sehat (maks 1 sdt). Tandai "(bahan pelengkap)".
3. Tulis tiap bahan SATU KALI per resep, dengan takaran spesifik (gram/sdm/butir) yang realistis untuk usia anak. Jangan menulis "secukupnya, sekitar 30-50 gr" untuk semua bahan.
4. Nama menu harus kreatif, mencantumkan bahan ibu, dan berbeda antar resep.

PERSONALISASI (WAJIB tercermin di isi resep, bukan hanya disebut):
5. USIA: tentukan tekstur & porsi sesuai usia (6-8 bln lumat/saring ±2-3 sdm; 9-11 bln cincang halus ±3-4 sdm; 12-24 bln makanan keluarga/finger food ±4-6 sdm). Tulis tekstur itu dengan detail di langkah memasak.
6. STATUS GIZI:
- Stunting/gizi kurang/berisiko/BB kurang → padatkan energi & protein (tambah minyak sehat, kurangi pengenceran, porsi dan frekuensi lebih padat).
- Gizi lebih/obesitas → kurangi lemak tambahan, tekankan serat & porsi pas.
- Normal → jaga seimbang.
Jelaskan alasan penyesuaian ini di Tips Penting.
7. ALERGI: pastikan tidak ada bahan alergi, dan beri tips singkat pencegahan kontaminasi silang HANYA bila relevan dengan alergi anak tersebut.
8. Usia < 12 bulan: DILARANG gula, garam, madu, kecap, saus, penyedap.
9. Kedua resep harus berbeda cara masak/tekstur (mis. bubur vs tim/kukus/tumis lunak/pancake/finger food bila usia sesuai), ditulis terpisah satu per satu.

FORMAT (urut, pisahkan Menu 1 dan Menu 2 dengan baris "---", tanpa kalimat pembuka/penutup, tanpa markdown tebal/tanda bintang):
Nama Menu: ...
Bahan-bahan:
- ...
Cara Membuat:
1. ...
Tips Penting: ... (2-3 kalimat spesifik untuk resep & kondisi anak ini, berbeda dari resep lainnya)

---

Nama Menu: ...
Bahan-bahan:
- ...
Cara Membuat:
1. ...
Tips Penting: ... (2-3 kalimat spesifik untuk resep & kondisi anak ini, berbeda dari resep lainnya)

Gunakan bahasa Indonesia yang hangat dan mudah dipahami ibu.
`;

        const excludedNote =
            excludedIngredients.length > 0
                ? `\nBahan berikut SUDAH DIKELUARKAN dan JANGAN dipakai: ${excludedIngredients
                      .map((e) => `${e.name} (${e.reason})`)
                      .join(', ')}.`
                : '';

        const userPrompt = `
Profil anak:
- Nama: ${baby.full_name}
- Usia: ${ageMonths} bulan
- Status gizi/kondisi terakhir: ${conditionStatus}
- Alergi: ${allergyText || 'Tidak ada'}
Bahan di rumah (semua wajib dipakai secara terpisah di masing-masing dari 2 menu): ${ingredientListText}.${excludedNote}
Buatkan 2 resep MPASI yang benar-benar terpisah satu sama lain (dipisahkan dengan "---") dan disesuaikan dengan profil di atas.
`;

        const ai = new GoogleGenAI({ apiKey });
        const envModel = process.env.GEMINI_MODEL?.trim();
        // Beban (503) dihitung per model, jadi coba beberapa model berbeda secara berurutan.
        // Daftar sengaja dibuat pendek supaya total waktu tetap terkendali.
        const modelsToTry = Array.from(
            new Set(
                [
                    envModel,
                    'gemini-3.8-flash',
                    'gemini-3.5-flash',
                    'gemini-3.5-flash-lite',
                    'gemini-3.1-flash-lite',
                ].filter((m): m is string => !!m)
            )
        );

        // Batas waktu total untuk seluruh request ini
        const deadline = Date.now() + TOTAL_BUDGET_MS;

        // Satu percobaan per model: kalau model 503/timeout/404, langsung pindah ke model berikutnya
        // (mengulang model yang sama beberapa detik kemudian jarang berhasil dan memakan waktu).
        const callGemini = async (prompt: string): Promise<string> => {
            let lastError: any;

            for (const modelName of modelsToTry) {
                const remaining = deadline - Date.now();
                if (remaining < MIN_CALL_WINDOW_MS) break;

                const callTimeout = Math.min(PER_CALL_TIMEOUT_MS, remaining);

                try {
                    const result = await withTimeout(
                        ai.models.generateContent({
                            model: modelName,
                            contents: prompt,
                            config: { systemInstruction, temperature: 0.7 },
                        }),
                        callTimeout,
                        modelName
                    );
                    const text = result.text?.trim();
                    if (text) return text;
                    lastError = new Error('Respons AI kosong');
                } catch (err: any) {
                    lastError = err;
                    console.error(`[${modelName}] gagal:`, err?.message || err);

                    if (isOverloadedError(err)) continue; // langsung coba model berikutnya
                    throw err;
                }
            }

            throw lastError || new Error('503 batas waktu AI habis, layanan sedang sibuk.');
        };

        // generate -> validasi -> jika melanggar, minta AI memperbaiki (maks 2 ronde)
        const generateValidatedRecommendation = async (): Promise<string> => {
            let prompt = userPrompt;
            let lastProblem = '';
            const MAX_ROUNDS = 2;

            for (let round = 1; round <= MAX_ROUNDS; round++) {
                if (Date.now() >= deadline) {
                    throw new Error('503 batas waktu AI habis');
                }

                const text = await callGemini(prompt);
                const problem = validateRecommendation(text, usableIngredients, allergens, ageMonths);
                if (!problem) return text;

                lastProblem = problem;
                console.warn(`Hasil AI ditolak (percobaan ${round}/${MAX_ROUNDS}): ${problem}`);
                prompt = `${userPrompt}
Jawaban sebelumnya DITOLAK karena: ${problem}.
Tulis ulang kedua resep secara terpisah (dipisahkan dengan "---") dari awal dan perbaiki kesalahan tersebut dengan tetap mengikuti semua aturan.`;
            }

            throw new Error(`AI_VALIDATION_FAILED: ${lastProblem}`);
        };

        let aiResponse: string;
        try {
            aiResponse = await generateValidatedRecommendation();
        } catch (aiErr: any) {
            const isValidation = String(aiErr?.message || '').startsWith('AI_VALIDATION_FAILED');
            if (isValidation || isOverloadedError(aiErr)) {
                console.error('Gagal generate rekomendasi AI:', aiErr?.message);
                res.status(503).json({
                    success: false,
                    message: 'AI belum bisa menyusun resep yang aman untuk data ini. Silakan coba lagi sebentar.',
                });
                return;
            }
            throw aiErr;
        }

        const { historyId, conversationId: savedConversationId } = await AiModel.saveMessage(
            userId,
            availableIngredients,
            aiResponse,
            baby.id,
            conversationId
        );

        res.status(200).json({
            success: true,
            data: {
                historyId,
                conversationId: savedConversationId,
                babyId: baby.id,
                babyName: baby.full_name,
                ageMonths,
                conditionStatus,
                usedIngredients: usableIngredients,
                excludedIngredients,
                recommendation: aiResponse,
            },
        });
    } catch (error: any) {
        console.error('Error recommendMenu:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mendapatkan rekomendasi dari AI.',
            detail: process.env.NODE_ENV !== 'production' ? error?.message : undefined,
        });
    }
};

export const getAiHistory = async (req: Request, res: Response): Promise<void> => {
    const userId = res.locals.userId;
    const rawBabyId = req.query?.babyId ?? req.query?.baby_id;
    const babyId =
        rawBabyId !== undefined &&
        rawBabyId !== null &&
        String(rawBabyId).trim() !== '' &&
        !Number.isNaN(Number(rawBabyId))
            ? Number(rawBabyId)
            : null;
    try {
        const history = await AiModel.getHistoryByUser(userId, babyId);
        res.status(200).json({ success: true, data: history });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Gagal mengambil riwayat AI.' });
    }
};

export const getAiHistoryDetail = async (req: Request, res: Response): Promise<void> => {
    const userId = res.locals.userId;
    const { id } = req.params;
    try {
        const detail = await AiModel.getHistoryById(Number(id));
        if (!detail || Number(detail.user_id) !== Number(userId)) {
            res.status(404).json({ success: false, message: 'Riwayat tidak ditemukan!' });
            return;
        }
        res.status(200).json({ success: true, data: detail });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Gagal mengambil detail riwayat.' });
    }
};

export const deleteAiHistory = async (req: Request, res: Response): Promise<void> => {
    const userId = res.locals.userId;
    const id = Number(req.params.id);
    try {
        const detail = await AiModel.getHistoryById(id);
        if (!detail || Number(detail.user_id) !== Number(userId)) {
            res.status(404).json({ success: false, message: 'Riwayat tidak ditemukan!' });
            return;
        }
        await AiModel.deleteHistory(id);
        res.status(200).json({ success: true, message: 'Riwayat berhasil dihapus!' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Gagal menghapus riwayat.' });
    }
};