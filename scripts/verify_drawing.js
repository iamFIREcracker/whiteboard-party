// Verifies drawing end to end, in a real browser, against a running server.
//
//     STATE_FILE=/tmp/verify.json PORT=3111 node index.js
//     node scripts/verify_drawing.js http://localhost:3111
//
// Uses the installed Google Chrome; VERIFY_BROWSER=webkit or =firefox selects a
// browser installed by Playwright instead (touch input is then not covered).
//
// Client A connects through a TCP proxy that delays everything the server sends,
// so that the time between a stroke and its echo is long enough to observe.
const net = require("net");
const playwright = require("playwright-core");
const { io } = require("socket.io-client");

const SERVER = new URL(process.argv[2] || "http://localhost:3000");
const BROWSER = process.env.VERIFY_BROWSER || "chromium";
const PROXY_PORT = 3999;
const ECHO_DELAY = 80;
const VIEWPORT = { width: 1440, height: 900 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const connections = new Set();
let accepting = true;
let failures = 0;

function check(name, passed, detail = "") {
  if (!passed) failures++;
  console.log(
    `${passed ? "PASS" : "FAIL"}  ${name}${detail && ` (${detail})`}`
  );
}

const proxy = net.createServer((client) => {
  if (!accepting) return client.destroy();
  const upstream = net.connect(SERVER.port || 80, SERVER.hostname);
  for (const end of [client, upstream]) {
    connections.add(end);
    end.on("error", () => {});
    end.on("close", () => connections.delete(end));
  }
  client.on("close", () => upstream.destroy());
  // Closing is delayed as well, or it would overtake the data still in transit.
  upstream.on("close", () => setTimeout(() => client.end(), ECHO_DELAY));
  client.pipe(upstream);
  upstream.on("data", (chunk) =>
    setTimeout(() => client.destroyed || client.write(chunk), ECHO_DELAY)
  );
});

function disconnect() {
  accepting = false;
  connections.forEach((connection) => connection.destroy());
}

async function openClient(browser, url, options = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, ...options });
  const page = await context.newPage();
  page.failures = [];
  page.on("pageerror", (error) => page.failures.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("infoModalSeen", "20220327.KVWVOR2VMI");
    window.colorAt = (x, y) => {
      const canvas = document.getElementById("defaultCanvas0");
      const ratio = window.devicePixelRatio;
      const { data } = canvas
        .getContext("2d")
        .getImageData(x * ratio, y * ratio, 1, 1);
      if (data[3] === 0) return "empty";
      return data[0] < 120 ? "ink" : data[0] < 220 ? "eraser" : "blank";
    };
    // Records the color of one point on every animation frame.
    window.watch = (x, y) => {
      window.watched = [];
      const sample = () => {
        window.watched.push(window.colorAt(x, y));
        window.watchId = requestAnimationFrame(sample);
      };
      sample();
    };
  });
  await page.goto(url);
  // The board is painted for the first time once the socket is connected.
  await page.waitForFunction(() => colorAt(5, 5) === "blank");
  await sleep(ECHO_DELAY * 4);
  page.color = (x, y) => page.evaluate(([x, y]) => colorAt(x, y), [x, y]);
  page.press = async (x, y) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
  };
  page.stroke = async (points) => {
    await page.press(...points[0]);
    for (const point of points.slice(1)) {
      await page.mouse.move(...point);
      await sleep(20);
    }
    await page.mouse.up();
  };
  page.choose = (id) =>
    page.evaluate((id) => document.getElementById(id).click(), id);
  return page;
}

// Reads the history of a room the way a client that has just connected does.
async function readHistory(url) {
  const socket = io(SERVER.origin, { extraHeaders: { referer: url } });
  const event = await new Promise((resolve) => socket.on("init", resolve));
  socket.close();
  return event.undo;
}

async function main() {
  await new Promise((resolve) => proxy.listen(PROXY_PORT, resolve));
  const browser = await playwright[BROWSER].launch(
    BROWSER === "chromium" ? { channel: "chrome" } : {}
  );
  console.log(`${BROWSER} ${browser.version()}`);
  const a = await openClient(browser, `http://localhost:${PROXY_PORT}/new`);
  const room = new URL(a.url()).pathname;
  const b = await openClient(browser, new URL(room, SERVER).href);
  const settle = () => sleep(ECHO_DELAY * 4);

  // Ink reaches the pointer.
  await a.press(200, 200);
  await a.mouse.move(260, 200);
  await sleep(50);
  check(
    "press and one move: ink at the press",
    (await a.color(201, 200)) === "ink"
  );
  check(
    "press and one move: ink at the pointer",
    (await a.color(259, 200)) === "ink"
  );
  await a.mouse.up();
  await settle();
  check(
    "still at the pointer after the echo",
    (await a.color(259, 200)) === "ink"
  );
  check("the other client agrees", (await b.color(259, 200)) === "ink");

  // A finished stroke never disappears while it waits for its echo.
  for (const next of ["stroke", "tap"]) {
    const y = next === "stroke" ? 300 : 340;
    await a.press(200, y);
    await a.mouse.move(300, y);
    await sleep(50);
    await a.evaluate((y) => watch(250, y), y);
    await a.mouse.up();
    await a.press(200, y + 200);
    if (next === "stroke") await a.mouse.move(300, y + 200);
    if (next === "tap") await a.mouse.up();
    await settle();
    const frames = await a.evaluate(() => {
      cancelAnimationFrame(watchId);
      return watched;
    });
    const missing = frames.filter((color) => color !== "ink").length;
    check(
      `finished stroke visible while a ${next} follows`,
      missing === 0,
      `missing in ${missing} of ${frames.length} frames`
    );
    if (next === "stroke") await a.mouse.up();
    await settle();
  }

  // Undo, redo, eraser.
  await a.choose("undo");
  await a.choose("undo");
  await settle();
  check(
    "undo removes the last strokes in both clients",
    (await a.color(250, 340)) === "blank" &&
      (await b.color(250, 340)) === "blank" &&
      (await a.color(250, 500)) === "blank" &&
      (await b.color(250, 500)) === "blank"
  );
  await a.choose("redo");
  await settle();
  check(
    "redo restores one in both clients",
    (await a.color(250, 500)) === "ink" && (await b.color(250, 500)) === "ink"
  );
  await a.choose("eraser");
  await a.press(230, 300);
  await a.mouse.move(280, 300);
  await sleep(50);
  check(
    "eraser cursor shown while erasing",
    (await a.color(280, 300)) === "eraser"
  );
  await a.mouse.up();
  await sleep(40);
  check(
    "eraser cursor gone on release, before the echo",
    (await a.color(280, 300)) === "blank"
  );
  await settle();
  check(
    "erased up to the last point in both clients",
    (await a.color(280, 300)) === "blank" &&
      (await b.color(280, 300)) === "blank"
  );
  await a.choose("marker");

  // Strokes in the older format, without repeated end points, render as authored.
  const raw = io(SERVER.origin, {
    extraHeaders: { referer: new URL(room, SERVER).href },
  });
  await new Promise((resolve) => raw.on("connect", resolve));
  const origin = {
    x: 2000 - VIEWPORT.width / 2,
    y: 1000 - VIEWPORT.height / 2,
  };
  const older = (i, y, xs) =>
    raw.emit("draw", {
      i,
      c: "black",
      p: xs.map((x) => ({ x: x + origin.x, y: y + origin.y })),
    });
  older("older-1", 600, [200, 240, 280]);
  older("older-2", 640, [200, 240, 280, 320, 360]);
  await settle();
  raw.close();
  check(
    "older 3-point stroke stays invisible",
    (await a.color(240, 600)) === "blank"
  );
  check(
    "older 5-point stroke keeps its extent",
    (await a.color(220, 640)) === "blank" &&
      (await a.color(280, 640)) === "ink" &&
      (await a.color(340, 640)) === "blank"
  );

  // Connection loss: one stroke awaiting its echo, one drawn while offline.
  await a.stroke([
    [700, 200],
    [800, 200],
  ]);
  await sleep(30);
  disconnect();
  await sleep(300);
  await a.stroke([
    [700, 300],
    [800, 300],
  ]);
  await sleep(100);
  check("stroke drawn offline is visible", (await a.color(750, 300)) === "ink");
  accepting = true;
  await sleep(7000);
  for (const [name, client] of [
    ["A", a],
    ["B", b],
  ]) {
    check(
      `client ${name} has both strokes after reconnecting`,
      (await client.color(750, 200)) === "ink" &&
        (await client.color(750, 300)) === "ink"
    );
  }

  await a.choose("btn-clear");
  await settle();
  check(
    "clear empties both clients",
    (await a.color(750, 200)) === "blank" &&
      (await b.color(750, 200)) === "blank"
  );

  // Quick successive strokes, as in handwriting: each starts before the echo of
  // the previous ones.
  const columns = [200, 230, 260, 290, 320, 350];
  for (const x of columns) {
    await a.press(x, 500);
    await a.mouse.move(x, 540);
    await a.mouse.up();
  }
  await sleep(20);
  const colorsAt = (client, y) =>
    Promise.all(columns.map((x) => client.color(x, y)));
  const allInk = (colors) => colors.every((color) => color === "ink");
  check("quick strokes all visible at once", allInk(await colorsAt(a, 520)));
  await settle();
  check(
    "quick strokes all visible in both clients after the echo",
    allInk(await colorsAt(a, 520)) && allInk(await colorsAt(b, 520))
  );
  const history = await readHistory(new URL(room, SERVER).href);
  check(
    "each quick stroke stored exactly once",
    history.length === columns.length &&
      new Set(history.map((shape) => shape.i)).size === columns.length,
    `${history.length} stored`
  );

  // A zoomed and panned view.
  await a.choose("btn-zoom-in");
  await a.choose("btn-zoom-in");
  await a.choose("handles");
  await a.stroke([
    [700, 600],
    [760, 560],
    [820, 520],
  ]);
  await sleep(3500); // the view eases towards its target
  await a.choose("marker");
  await a.press(900, 300);
  await a.mouse.move(980, 340);
  await sleep(50);
  check(
    "zoomed and panned: ink from press to pointer",
    (await a.color(901, 300)) === "ink" && (await a.color(979, 340)) === "ink"
  );
  await a.mouse.up();
  await settle();
  check(
    "zoomed and panned: unchanged by the echo",
    (await a.color(901, 300)) === "ink" && (await a.color(979, 340)) === "ink"
  );

  // Other input: right click, touch, second finger.
  await a.mouse.click(400, 400, { button: "right" });
  const clients = [
    ["A", a],
    ["B", b],
  ];
  if (BROWSER === "chromium") {
    const t = await openClient(browser, new URL(room, SERVER).href, {
      hasTouch: true,
    });
    const session = await t.context().newCDPSession(t);
    const touch = (type, ...points) =>
      session.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map(([x, y], id) => ({ x, y, id })),
      });
    await touch("touchStart", [900, 200]);
    await touch("touchMove", [960, 200]);
    await sleep(50);
    check("touch: ink at the finger", (await t.color(959, 200)) === "ink");
    await touch("touchEnd");
    await settle();
    check(
      "touch: the other client agrees",
      (await b.color(959, 200)) === "ink"
    );
    await touch("touchStart", [900, 400]);
    await touch("touchStart", [900, 400], [1000, 500]);
    await touch("touchMove", [920, 400], [1020, 500]);
    await touch("touchEnd", [920, 400]);
    await touch("touchMove", [940, 400]);
    await touch("touchEnd");
    await settle();
    clients.push(["touch", t]);
  }

  for (const [name, client] of clients) {
    check(
      `no page errors in client ${name}`,
      client.failures.length === 0,
      client.failures.join("; ")
    );
  }

  await b.screenshot({ path: process.env.SCREENSHOT || undefined });
  await browser.close();
  proxy.close();
  disconnect();
  console.log(failures ? `${failures} failed` : "All passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
