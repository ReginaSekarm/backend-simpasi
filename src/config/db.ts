import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

dotenv.config();

const isLocal = !process.env.DB_HOST || process.env.DB_HOST === 'localhost';

const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'simpasi_db',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    ...(isLocal
        ? {}
        : { ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true } }),
});

export default pool;