# Cauce — alertas de crecidas con datos de la DGA

App Android que avisa si viene una crecida en un punto concreto, cruzando **caudales y lluvia medidos en tiempo real** (DGA) con **pronóstico de lluvia e isoterma** (Open-Meteo).

La hice para acampar en Longotoma (desembocadura de los ríos Petorca y La Ligua) y después la generalicé: marcas cualquier punto en el mapa y la app vigila solo los ríos y estaciones de las cuencas que llegan a ese lugar.

## Cómo funciona

```
DGA (DGASAT)  ──►  ingesta y limpieza  ──►  validación  ──►  evaluación contra umbrales  ──►  alerta en el teléfono
Open-Meteo    ──►  pronóstico 24/48 h  ──┘
```

1. **Ingesta.** El servidor (`server/`, funciones serverless en Vercel) consulta el sistema DGASAT de la DGA: caudal, nivel y lluvia instantánea de cada estación. El sistema es antiguo y lento (1–3 min por consulta), así que las respuestas se cachean con *stale-while-revalidate*.
2. **Validación.** Cada serie se revisa antes de usarla: si el último dato tiene más de 2,5 h, la estación se marca como sin datos en vez de mostrar un valor viejo como si fuera actual. Cuando no hay datos, la app lo dice.
3. **Evaluación.** Los caudales se comparan con los **umbrales oficiales** de la DGA (azul / amarillo / rojo) y la lluvia con reglas calibradas contra un evento real (temporales de junio 2024). El resultado es un nivel: *Sin riesgo, Precaución, Alerta* o *Peligro*, con las razones explicadas.
4. **Cuencas.** Para un punto marcado, `/api/cuenca` delimita la cuenca (MERIT-Hydro) y filtra el catálogo de 1.456 estaciones a las que realmente drenan hacia ese punto.
5. **Alertas.** En Android, un servicio en primer plano revisa cada 15 minutos (también con el teléfono en reposo) y notifica por un canal de alarma.

## Decisiones que importaron

- **Fuente fea pero confiable > fuente bonita pero inconsistente.** El mapa moderno de la DGA a veces entrega series cortadas (un solo punto de hace 72 h); por eso la ingesta usa DGASAT. Del mapa solo se tomaron una vez el catálogo de estaciones y los umbrales oficiales (`server/data/`). Desde diciembre de 2026 el mapa exige verificación humana (Cloudflare Turnstile): Cauce no intenta saltarla y sigue funcionando con DGASAT + esos datos guardados. Lo único que se perdió son las alertas oficiales masivas del mapa, y la API lo informa (`alertasOficiales: false`).
- **Evitar falsos positivos.** Los radares de lluvia "ven" lluvia falsa sobre la cordillera y los modelos globales (GloFAS) exageran en ríos chicos: si hay medición DGA, manda la medición.
- **Nunca callar una falla.** Un dato viejo que parece nuevo es peor que no tener dato.

## Stack

- **Servidor:** Node.js 22 en Vercel (`server/api/*.js`, lógica en `server/lib/`).
- **App:** Vite + Leaflet, empaquetada para Android con Capacitor 7; servicio nativo en Java (`WatchService`).
- **Datos:** DGA (DGASAT y SAT), Open-Meteo, MERIT-Hydro.

## Endpoints

| Endpoint | Qué devuelve |
|---|---|
| `/api/zona?z=longotoma` | Evaluación de riesgo de una zona, con razones |
| `/api/red` | Red de estaciones DGA |
| `/api/estaciones?c=` | Mediciones de estaciones específicas |
| `/api/cuenca?lat=&lon=` | Cuenca de un punto y estaciones que drenan hacia él |

## Correr localmente

```bash
npm install
npm run dev          # app web
cd server && npx vercel dev   # API
```

> Proyecto personal. Las alertas son orientativas: ante una emergencia, sigue siempre las indicaciones de SENAPRED.
