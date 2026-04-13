import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { config } from "./config.js";
import { ACADEMIES, ALLOWED_ACADEMIES } from "./constants.js";
import { pool, withTransaction } from "./db.js";

const app = express();

if (config.trustProxy) {
  app.set("trust proxy", 1);
}

app.use(helmet({
  crossOriginResourcePolicy: false
}));
app.use(express.json({ limit: "100kb" }));
app.use(rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  standardHeaders: true,
  legacyHeaders: false
}));

function isNonEmptyString(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

function validateSubmitPayload(body) {
  const errors = [];

  if (!isNonEmptyString(body.resultId, 64)) {
    errors.push("resultId is required");
  }
  if (!isNonEmptyString(body.campusRole, 128)) {
    errors.push("campusRole is required");
  }
  if (!isNonEmptyString(body.clientId, 64)) {
    errors.push("clientId is required");
  }
  if (!ALLOWED_ACADEMIES.includes(body.academyName)) {
    errors.push("academyName is invalid");
  }
  if (body.sectName && typeof body.sectName !== "string") {
    errors.push("sectName is invalid");
  }
  if (!Number.isFinite(body.timestamp) || body.timestamp <= 0) {
    errors.push("timestamp is invalid");
  }

  return errors;
}

async function getRankingRows(connection = pool) {
  const [statsRows] = await connection.query(`
    SELECT academy_name, sect_name, count, updated_at
    FROM sect_stats
    ORDER BY count DESC, academy_name ASC
  `);
  const [totalRows] = await connection.query(`
    SELECT COALESCE(SUM(count), 0) AS total
    FROM sect_stats
  `);

  const total = Number(totalRows[0]?.total || 0);
  const updatedAt = statsRows[0]?.updated_at || null;

  return {
    total,
    updatedAt,
    items: ACADEMIES.map((academy) => {
      const matched = statsRows.find((row) => row.academy_name === academy.name);
      const count = Number(matched?.count || 0);
      return {
        name: academy.name,
        sect: academy.sect,
        count,
        ratio: total > 0 ? Number((count / total).toFixed(6)) : 0
      };
    }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"))
  };
}

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({
      ok: true,
      source: "remote",
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: "database unavailable"
    });
  }
});

app.get("/api/ranking", async (req, res, next) => {
  try {
    const ranking = await getRankingRows();
    res.json({
      total: ranking.total,
      updatedAt: ranking.updatedAt ? new Date(ranking.updatedAt).toISOString() : new Date().toISOString(),
      source: "remote",
      items: ranking.items
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/results", async (req, res, next) => {
  const errors = validateSubmitPayload(req.body);
  if (errors.length > 0) {
    return res.status(400).json({
      message: "invalid payload",
      errors
    });
  }

  const { resultId, academyName, campusRole, sectName, clientId, timestamp } = req.body;

  try {
    const result = await withTransaction(async (connection) => {
      const [existingResultRows] = await connection.query(
        "SELECT id FROM test_results WHERE result_id = ? LIMIT 1",
        [resultId.trim()]
      );
      if (existingResultRows.length > 0) {
        return { duplicated: true };
      }

      const [recentRows] = await connection.query(
        `
          SELECT id
          FROM test_results
          WHERE client_id = ?
            AND created_at >= (NOW() - INTERVAL ? SECOND)
          LIMIT 1
        `,
        [clientId.trim(), config.clientSubmitCooldownSeconds]
      );
      if (recentRows.length > 0) {
        return { throttled: true };
      }

      await connection.query(
        `
          INSERT INTO test_results (
            result_id,
            academy_name,
            campus_role,
            sect_name,
            client_id,
            client_timestamp
          ) VALUES (?, ?, ?, ?, ?, FROM_UNIXTIME(? / 1000))
        `,
        [resultId.trim(), academyName.trim(), campusRole.trim(), sectName ? sectName.trim() : "", clientId.trim(), timestamp]
      );

      await connection.query(
        `
          INSERT INTO sect_stats (academy_name, sect_name, count, updated_at)
          VALUES (?, ?, 1, NOW())
          ON DUPLICATE KEY UPDATE
            count = count + 1,
            updated_at = NOW()
        `,
        [academyName.trim(), sectName ? sectName.trim() : ""]
      );

      return { duplicated: false, throttled: false };
    });

    if (result.duplicated) {
      return res.status(200).json({
        ok: true,
        duplicated: true
      });
    }

    if (result.throttled) {
      return res.status(429).json({
        message: "too many submissions from this client"
      });
    }

    res.status(201).json({
      ok: true,
      duplicated: false
    });
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({
    message: "internal server error"
  });
});

app.listen(config.port, () => {
  console.log(`xia-ke-ling api listening on ${config.port}`);
});
