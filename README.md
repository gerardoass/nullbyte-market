# NULLBYTE — Software Market

Frontend estático y API Cloudflare Workers conectada a Turso.

## Archivos del proyecto
- `index.html`: tienda web.
- `worker.js`: API que conecta con Turso.
- `schema.sql`: esquema inicial de la base de datos.

## Secretos del Worker
Configura en Cloudflare: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` y `SESSION_SECRET`. Nunca publiques los tokens ni contraseñas en GitHub o en el HTML.

## Despliegue
1. Sustituye el código del Worker por `worker.js` y despliega.
2. Publica `index.html` en un hosting estático.
3. El Worker crea la tabla `products` automáticamente.

## Datos anteriores
Los productos que existían en D1 no se migran automáticamente a Turso. La nueva base empieza vacía.

## Archivos digitales
El formulario conserva el nombre del archivo seleccionado, pero no almacena el archivo ni ofrece una descarga real.