import pool from '../config/db.js';

const TITLE_MAX_LENGTH = 60;
// query lebih panjang dari ini dianggap prompt lama (bukan daftar bahan), jadi tidak dipecah jadi chip
const KEYWORD_QUERY_MAX_LENGTH = 200;

// judul obrolan diambil dari bahan yang diketik user di pesan pertama (dipotong)
const buildTitle = (query: string): string => {
    const clean = String(query ?? '').trim().replace(/\s+/g, ' ');
    if (clean === '') return 'Obrolan baru';
    return clean.length > TITLE_MAX_LENGTH
        ? `${clean.slice(0, TITLE_MAX_LENGTH - 3).trimEnd()}...`
        : clean;
};

const splitIngredients = (query: string): string[] => {
    if (!query || query.length > KEYWORD_QUERY_MAX_LENGTH) return [];
    return query
        .split(/[,;\n&+]+|\s+dan\s+/i)
        .map((s) => s.trim().replace(/\s+/g, ' '))
        .filter((s) => s !== '');
};

const countRecipes = (response: string): number => (response.match(/Nama Menu:/gi) || []).length;

// ringkasan satu obrolan (1 obrolan = banyak pesan di ai_search_history)
const summarizeConversation = (conv: any, messages: any[]) => {
    const seen = new Set<string>();
    const keywords: string[] = [];
    let recipeCount = 0;

    for (const m of messages) {
        for (const item of splitIngredients(String(m.query ?? ''))) {
            const key = item.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            keywords.push(item);
        }
        recipeCount += countRecipes(String(m.response ?? ''));
    }

    const last = messages[messages.length - 1];

    return {
        id: conv.id, // id obrolan (dipakai untuk detail & hapus)
        conversation_id: conv.id,
        user_id: conv.user_id,
        baby_id: conv.baby_id,
        title: conv.title,
        query: conv.title,
        response: last?.response ?? '',
        keywords,
        recipe_count: recipeCount,
        message_count: messages.length,
        // created_at diisi waktu aktivitas terakhir supaya pengelompokan Hari Ini / Kemarin di FE mengikuti obrolan terbaru
        created_at: conv.updated_at,
        started_at: conv.created_at,
        updated_at: conv.updated_at,
    };
};

const saveMessage = async (
    userId: number,
    query: string,
    response: string,
    babyId?: number | null,
    conversationId?: number | null
): Promise<{ historyId: number; conversationId: number }> => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        let convId: number | null = conversationId ?? null;
        if (convId) {
            await conn.query('UPDATE ai_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [convId]);
        } else {
            const [convResult]: any = await conn.query(
                'INSERT INTO ai_conversations (user_id, baby_id, title) VALUES (?, ?, ?)',
                [userId, babyId ?? null, buildTitle(query)]
            );
            convId = convResult.insertId as number;
        }

        const [result]: any = await conn.query(
            'INSERT INTO ai_search_history (user_id, baby_id, conversation_id, query, response) VALUES (?, ?, ?, ?, ?)',
            [userId, babyId ?? null, convId, query, response]
        );

        await conn.commit();
        return { historyId: result.insertId as number, conversationId: convId as number };
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
};

export const AiModel = {
    // query = bahan yang diketik user (bukan seluruh prompt)
    // conversationId kosong -> otomatis membuat obrolan baru
    saveMessage,

    saveHistory: async (userId: number, query: string, response: string, babyId?: number | null) => {
        const { historyId } = await saveMessage(userId, query, response, babyId);
        return historyId;
    },

    getConversationById: async (id: number) => {
        const [rows]: any = await pool.query('SELECT * FROM ai_conversations WHERE id = ?', [id]);
        return rows[0];
    },

    // daftar riwayat = satu baris per OBROLAN (bukan per pesan), terbaru di atas
    getHistoryByUser: async (userId: number, babyId?: number | null) => {
        const params: any[] = [userId];
        let babyFilter = '';
        if (babyId) {
            babyFilter = ' AND baby_id = ?';
            params.push(babyId);
        }

        const [convs]: any = await pool.query(
            `SELECT id, user_id, baby_id, title, created_at, updated_at
             FROM ai_conversations
             WHERE user_id = ?${babyFilter}
             ORDER BY updated_at DESC, id DESC LIMIT 100`,
            params
        );
        if (convs.length === 0) return [];

        const [msgs]: any = await pool.query(
            `SELECT id, conversation_id, query, response, created_at
             FROM ai_search_history
             WHERE conversation_id IN (?)
             ORDER BY created_at ASC, id ASC`,
            [convs.map((c: any) => c.id)]
        );

        const byConv = new Map<number, any[]>();
        for (const m of msgs) {
            const key = Number(m.conversation_id);
            if (!byConv.has(key)) byConv.set(key, []);
            byConv.get(key)!.push(m);
        }

        return convs.map((c: any) => summarizeConversation(c, byConv.get(Number(c.id)) ?? []));
    },

    // detail satu obrolan beserta seluruh pesannya (urut lama -> baru)
    getHistoryById: async (id: number) => {
        const [convRows]: any = await pool.query('SELECT * FROM ai_conversations WHERE id = ?', [id]);
        const conv = convRows[0];
        if (!conv) return undefined;

        const [msgs]: any = await pool.query(
            `SELECT id, query, response, created_at
             FROM ai_search_history
             WHERE conversation_id = ?
             ORDER BY created_at ASC, id ASC`,
            [id]
        );

        const last = msgs[msgs.length - 1];
        return {
            ...summarizeConversation(conv, msgs),
            ingredients: last?.query ?? '', // bahan pesan terakhir
            messages: msgs,
        };
    },

    // hapus satu obrolan beserta semua pesannya
    deleteHistory: async (id: number) => {
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query('DELETE FROM ai_search_history WHERE conversation_id = ?', [id]);
            await conn.query('DELETE FROM ai_conversations WHERE id = ?', [id]);
            await conn.commit();
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    },

    // ambil kondisi stunting terbaru dari pemeriksaan terakhir anak
    getLatestConditionByBaby: async (babyId: number) => {
        const [rows]: any = await pool.query(
            `SELECT condition_status FROM stunting_checkups
             WHERE baby_id = ? ORDER BY checkup_date DESC LIMIT 1`,
            [babyId]
        );
        return rows[0]?.condition_status || null;
    }
};