const ADMIN_USERNAME = "gerarzdx";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json; charset=utf-8",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function signingKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function createSession(username, secret) {
  const header = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({
    sub: username,
    exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60,
  })));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "HMAC", await signingKey(secret), new TextEncoder().encode(unsigned)
  );
  return `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;
}

async function verifySession(request, secret) {
  if (!secret) return false;
  try {
    const authorization = request.headers.get("Authorization") || "";
    if (!authorization.startsWith("Bearer ")) return false;
    const parts = authorization.slice(7).split(".");
    if (parts.length !== 3) return false;
    const valid = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      fromBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
    return Boolean(payload.sub && payload.exp > Math.floor(Date.now() / 1000));
  } catch {
    return false;
  }
}

function toTursoValue(value) {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

function fromTursoValue(value) {
  if (!value || value.type === "null") return null;
  if (value.type === "integer") return Number(value.value);
  if (value.type === "float") return value.value;
  if (value.type === "blob") return value.base64;
  return value.value;
}

async function executeSQL(env, sql, args = [], wantRows = true) {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error("Falta configurar TURSO_DATABASE_URL o TURSO_AUTH_TOKEN.");
  }

  const endpoint = env.TURSO_DATABASE_URL
    .replace(/^libsql:\/\//, "https://")
    .replace(/\/+$/, "");

  const response = await fetch(`${endpoint}/v2/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      baton: null,
      requests: [
        {
          type: "execute",
          stmt: {
            sql,
            args: args.map(toTursoValue),
            want_rows: wantRows,
          },
        },
        { type: "close" },
      ],
    }),
  });

  if (!response.ok) throw new Error(`Error de conexión con Turso (${response.status}).`);
  const payload = await response.json();
  const first = payload.results?.[0];
  if (!first || first.type === "error") {
    throw new Error(first?.error?.message || "Turso no pudo ejecutar la consulta.");
  }
  return first.response.result;
}

async function ensureSchema(env) {
  await executeSQL(env, `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    price REAL NOT NULL,
    image TEXT DEFAULT 'custom',
    fileName TEXT DEFAULT ''
  )`, [], false);
}

function resultRows(result) {
  const columns = result.cols.map(column => column.name);
  return result.rows.map(row => {
    const item = {};
    columns.forEach((column, index) => { item[column] = fromTursoValue(row[index]); });
    return item;
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" && request.method === "GET") {
      return json({ message: "NULLBYTE API activa", database: "Turso" });
    }

    if (path === "/api/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
        return json({ error: "Falta configurar la autenticación del administrador en Cloudflare." }, 500);
      }
      try {
        const data = await request.json();
        if (data.username !== ADMIN_USERNAME || data.password !== env.ADMIN_PASSWORD) {
          return json({ error: "Usuario o contraseña incorrectos." }, 401);
        }
        const token = await createSession(ADMIN_USERNAME, env.SESSION_SECRET);
        return json({ success: true, token });
      } catch {
        return json({ error: "No se pudo procesar el inicio de sesión." }, 400);
      }
    }

    if (path === "/api/session" && request.method === "GET") {
      const valid = await verifySession(request, env.SESSION_SECRET || "");
      return json({ authenticated: valid }, valid ? 200 : 401);
    }

    if (path === "/api/products" && request.method === "GET") {
      try {
        await ensureSchema(env);
        // No enviar imágenes codificadas en Base64 junto con los datos del catálogo.
        const result = await executeSQL(
          env,
          "SELECT id, title, category, description, price, CASE WHEN substr(image, 1, 5) = 'data:' THEN 'uploaded' ELSE image END AS image, fileName FROM products ORDER BY id DESC"
        );
        return new Response(JSON.stringify(resultRows(result)), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Cache-Control": "no-store",
          },
        });
      } catch (error) {
        return json({ error: error.message || "No se pudo cargar el catálogo." }, 500);
      }
    }

    // Las imágenes se entregan en una petición independiente al acercarse su tarjeta a pantalla.
    const productImageRoute = path.match(/^\/api\/products\/(\d+)\/image$/);
    if (productImageRoute && request.method === "GET") {
      const productId = Number(productImageRoute[1]);
      if (!Number.isSafeInteger(productId) || productId <= 0) {
        return json({ error: "Identificador de producto no válido." }, 400);
      }

      try {
        await ensureSchema(env);
        const result = await executeSQL(
          env,
          "SELECT image FROM products WHERE id = ? LIMIT 1",
          [productId]
        );
        const imageValue = String(resultRows(result)[0]?.image || "");
        const match = imageValue.match(/^data:(image\/(?:png|jpeg|webp|gif|svg\+xml|avif|bmp));base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!match) return json({ error: "La imagen del producto no está disponible." }, 404);

        const binary = atob(match[2].replace(/\s/g, ""));
        const imageBytes = Uint8Array.from(binary, character => character.charCodeAt(0));
        return new Response(imageBytes, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": match[1].toLowerCase(),
            "Cache-Control": "public, max-age=60",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch (error) {
        return json({ error: error.message || "No se pudo cargar la imagen." }, 500);
      }
    }

    if (path === "/api/products" && request.method === "POST") {
      if (!await verifySession(request, env.SESSION_SECRET || "")) {
        return json({ error: "Sesión no válida o expirada." }, 401);
      }
      try {
        const data = await request.json();
        const title = String(data.title || "").trim().slice(0, 150);
        const category = String(data.category || "").trim().slice(0, 60);
        const description = String(data.description || "").trim().slice(0, 2000);
        const price = Number(data.price);
        const image = String(data.image || "custom");
        const fileName = String(data.fileName || "").slice(0, 255);

        if (!title || !category || !description || !Number.isFinite(price) || price < 0) {
          return json({ error: "Los datos del producto no son válidos." }, 400);
        }
        if (image.length > 1_500_000) {
          return json({ error: "La imagen supera el tamaño permitido." }, 413);
        }

        await ensureSchema(env);
        await executeSQL(
          env,
          "INSERT INTO products (id, title, category, description, price, image, fileName) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [Date.now(), title, category, description, price, image, fileName],
          false
        );
        return json({ success: true });
      } catch (error) {
        return json({ error: error.message || "No se pudo guardar el producto." }, 500);
      }
    }

    const productRoute = path.match(/^\/api\/products\/(\d+)$/);
    if (productRoute && (request.method === "PUT" || request.method === "DELETE")) {
      if (!await verifySession(request, env.SESSION_SECRET || "")) {
        return json({ error: "Sesión no válida o expirada." }, 401);
      }

      const productId = Number(productRoute[1]);
      if (!Number.isSafeInteger(productId) || productId <= 0) {
        return json({ error: "Identificador de producto no válido." }, 400);
      }

      try {
        await ensureSchema(env);

        if (request.method === "DELETE") {
          await executeSQL(
            env,
            "DELETE FROM products WHERE id = ?",
            [productId],
            false
          );
          return json({ success: true });
        }

        const data = await request.json();
        const title = String(data.title || "").trim().slice(0, 150);
        const category = String(data.category || "").trim().slice(0, 60);
        const description = String(data.description || "").trim().slice(0, 2000);
        const price = Number(data.price);
        const hasImageUpdate = Object.prototype.hasOwnProperty.call(data, "image");
        const image = hasImageUpdate ? String(data.image || "custom") : null;
        const fileName = String(data.fileName || "").slice(0, 255);

        if (!title || !category || !description || !Number.isFinite(price) || price < 0) {
          return json({ error: "Los datos del producto no son válidos." }, 400);
        }
        if (hasImageUpdate && image.length > 1_500_000) {
          return json({ error: "La imagen supera el tamaño permitido." }, 413);
        }

        if (hasImageUpdate) {
          await executeSQL(
            env,
            "UPDATE products SET title = ?, category = ?, description = ?, price = ?, image = ?, fileName = ? WHERE id = ?",
            [title, category, description, price, image, fileName, productId],
            false
          );
        } else {
          await executeSQL(
            env,
            "UPDATE products SET title = ?, category = ?, description = ?, price = ?, fileName = ? WHERE id = ?",
            [title, category, description, price, fileName, productId],
            false
          );
        }
        return json({ success: true });
      } catch (error) {
        return json({ error: error.message || "No se pudo modificar el producto." }, 500);
      }
    }

    return json({ error: "Ruta no encontrada." }, 404);
  },
};
