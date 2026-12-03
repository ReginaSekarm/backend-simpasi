import pool from '../config/db.js';

// true  = resep harus memuat SEMUA bahan yang dipilih
// false = resep cukup memuat SALAH SATU bahan yang dipilih
const MATCH_ALL_SELECTED = false;

// kata kunci untuk tiap kategori bahan pada filter menu
export const FOOD_CATEGORY_KEYWORDS: Record<string, string[]> = {
    ayam: ['ayam'],
    daging: ['daging', 'sapi', 'kambing', 'bebek'],
    ikan: ['ikan', 'salmon', 'tuna', 'kembung', 'lele', 'tongkol', 'teri', 'nila', 'gurame', 'bandeng', 'patin'],
    seafood: ['seafood', 'udang', 'cumi', 'kerang', 'kepiting', 'rajungan'],
    telur: ['telur'],
    umbi: ['ubi', 'kentang', 'singkong', 'talas'],
    sayuran: ['sayur', 'sayuran', 'bayam', 'brokoli', 'wortel', 'labu', 'buncis', 'kangkung', 'sawi', 'tomat', 'kubis', 'kembang kol', 'zucchini', 'timun', 'jagung', 'kelor'],
    buah: ['buah', 'pisang', 'apel', 'pepaya', 'alpukat', 'mangga', 'jeruk', 'melon', 'semangka', 'stroberi'],
    kacang: ['kacang', 'tahu', 'tempe', 'kedelai', 'edamame']
};

// ubah teks jadi huruf kecil, tanda baca jadi spasi, diapit spasi
// contoh: "Ubi-ubian, Wortel" -> " ubi ubian wortel "
const normalizeText = (text: unknown): string => {
    let result = '';
    for (const char of String(text ?? '').toLowerCase()) {
        result += char >= 'a' && char <= 'z' ? char : ' ';
    }
    return ' ' + result.split(' ').filter((word) => word !== '').join(' ') + ' ';
};

// cek apakah resep memuat salah satu kata kunci dari kategori (cocok per kata utuh)
const matchesCategory = (recipe: any, categoryKey: string): boolean => {
    const text = normalizeText(`${recipe.title} ${recipe.ingredients}`);
    const keywords = FOOD_CATEGORY_KEYWORDS[categoryKey] ?? [];
    return keywords.some((keyword) => text.includes(' ' + keyword + ' '));
};

// ---------- Deteksi otomatis tabel komentar ----------
// Mencari tabel yang punya kolom recipe_id, user_id, dan isi komentar, lalu
// membuat subquery penghitung komentar. Hasil disimpan supaya hanya dicek sekali.
const PARENT_COLUMNS = ['parent_id', 'parent_comment_id', 'reply_to_id', 'reply_to', 'comment_id'];
const CONTENT_COLUMNS = ['content', 'comment', 'isi', 'text', 'message'];

let commentCountSql: string | null = null;

const detectCommentCountSql = async (): Promise<string | null> => {
    if (commentCountSql) return commentCountSql;

    const [rows]: any = await pool.query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> 'recipes'`
    );

    const tables: Record<string, string[]> = {};
    for (const row of rows) {
        (tables[row.t] ??= []).push(String(row.c).toLowerCase());
    }

    const candidates = Object.entries(tables).filter(
        ([, cols]) =>
            cols.includes('recipe_id') &&
            cols.includes('user_id') &&
            CONTENT_COLUMNS.some((c) => cols.includes(c))
    );
    if (candidates.length === 0) return null;

    // utamakan tabel yang namanya mengandung "comment"
    const picked = candidates.find(([name]) => name.toLowerCase().includes('comment')) ?? candidates[0]!;
    const [tableName, cols] = picked;
    const parentCol = PARENT_COLUMNS.find((c) => cols.includes(c));

    commentCountSql =
        `(SELECT COUNT(*) FROM \`${tableName}\` c
           WHERE c.recipe_id = r.id
             ${parentCol ? `AND c.\`${parentCol}\` IS NULL` : ''}
             AND c.user_id <> r.created_by)`;

    console.log(`[getAllByKader] tabel komentar terdeteksi: ${tableName}, kolom induk: ${parentCol ?? '(tidak ada)'}`);
    return commentCountSql;
};

export const RecipeModel = {
    // user: resep terpublikasi, bisa difilter usia, bahan makanan, dan nama
    getPublished: async (filters?: { ageCategory?: string | undefined; search?: string | undefined; bahan?: string[] | undefined }) => {
        let query = `SELECT * FROM recipes WHERE status = 'terpublikasi'`;
        const params: any[] = [];

        if (filters?.ageCategory) {
            query += ' AND age_category = ?';
            params.push(filters.ageCategory);
        }
        if (filters?.search) {
            query += ' AND title LIKE ?';
            params.push(`%${filters.search}%`);
        }

        query += ' ORDER BY created_at DESC';
        const [rows]: any = await pool.query(query, params);

        const selected = filters?.bahan ?? [];
        if (selected.length === 0) return rows;

        return rows.filter((recipe: any) =>
            MATCH_ALL_SELECTED
                ? selected.every((key) => matchesCategory(recipe, key))
                : selected.some((key) => matchesCategory(recipe, key))
        );
    },

    getById: async (id: number) => {
        const [rows]: any = await pool.query('SELECT * FROM recipes WHERE id = ?', [id]);
        return rows[0];
    },

    // kader: lihat resep miliknya, bisa difilter status dan dicari berdasarkan nama
    // comments_count = jumlah komentar utama dari pengguna lain (komentar kader sendiri tidak dihitung)
    // Jika penghitungan komentar gagal, otomatis pakai query biasa supaya daftar resep tetap tampil.
    getAllByKader: async (kaderId: number, status?: 'draft' | 'terpublikasi', search?: string) => {
        const filterSql: string[] = [];
        const filterParams: any[] = [];

        if (status) {
            filterSql.push('AND r.status = ?');
            filterParams.push(status);
        }
        if (search) {
            filterSql.push('AND r.title LIKE ?');
            filterParams.push(`%${search}%`);
        }
        const tail = `${filterSql.join(' ')} ORDER BY r.created_at DESC`;

        try {
            const countSql = await detectCommentCountSql();
            if (!countSql) {
                console.error('[getAllByKader] tabel komentar tidak ditemukan di database, badge komentar dinonaktifkan');
            } else {
                const [rows] = await pool.query(
                    `SELECT r.*, ${countSql} AS comments_count
                     FROM recipes r WHERE r.created_by = ? ${tail}`,
                    [kaderId, ...filterParams]
                );
                return rows;
            }
        } catch (error: any) {
            console.error('[getAllByKader] hitung komentar gagal, pakai query biasa:', error?.sqlMessage || error?.message);
        }

        const [rows] = await pool.query(
            `SELECT r.* FROM recipes r WHERE r.created_by = ? ${tail}`,
            [kaderId, ...filterParams]
        );
        return rows;
    },

    // jumlah resep kader per tab (Semua / Draft / Terpublikasi), tidak terpengaruh pencarian
    getCountsByKader: async (kaderId: number) => {
        const [rows]: any = await pool.query(
            `SELECT
                COUNT(*) AS total,
                COALESCE(SUM(status = 'draft'), 0) AS draft,
                COALESCE(SUM(status = 'terpublikasi'), 0) AS terpublikasi
             FROM recipes WHERE created_by = ?`,
            [kaderId]
        );
        return {
            all: Number(rows[0].total),
            draft: Number(rows[0].draft),
            terpublikasi: Number(rows[0].terpublikasi)
        };
    },

    create: async (data: {
        createdBy: number;
        title: string;
        photoUrl?: string;
        ageCategory?: string;
        ingredients: string;
        steps: string;
        proteinG?: number;
        carbsG?: number;
        fatG?: number;
        calories?: number;
        tips?: string;
        storageTips?: string;
        status: 'draft' | 'terpublikasi';
    }) => {
        const [result]: any = await pool.query(
            `INSERT INTO recipes
            (created_by, title, photo_url, age_category, ingredients, steps,
             protein_g, carbs_g, fat_g, calories, tips, storage_tips, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                data.createdBy, data.title, data.photoUrl || null, data.ageCategory || null,
                data.ingredients, data.steps,
                data.proteinG ?? null, data.carbsG ?? null, data.fatG ?? null, data.calories ?? null,
                data.tips || null, data.storageTips || null, data.status
            ]
        );
        return result.insertId;
    },

    update: async (id: number, data: {
        title: string;
        photoUrl?: string;
        ageCategory?: string;
        ingredients: string;
        steps: string;
        proteinG?: number;
        carbsG?: number;
        fatG?: number;
        calories?: number;
        tips?: string;
        storageTips?: string;
        status: 'draft' | 'terpublikasi';
    }) => {
        await pool.query(
            `UPDATE recipes SET
            title = ?, photo_url = ?, age_category = ?, ingredients = ?, steps = ?,
            protein_g = ?, carbs_g = ?, fat_g = ?, calories = ?, tips = ?, storage_tips = ?, status = ?
            WHERE id = ?`,
            [
                data.title, data.photoUrl || null, data.ageCategory || null,
                data.ingredients, data.steps, data.proteinG ?? null, data.carbsG ?? null, data.fatG ?? null,
                data.calories ?? null, data.tips || null, data.storageTips || null, data.status, id
            ]
        );
    },

    remove: async (id: number) => {
        await pool.query('DELETE FROM recipes WHERE id = ?', [id]);
    }
};