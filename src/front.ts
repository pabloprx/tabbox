// The picture on the front page: one command, and which device takes which job.
const FILES = ["auth", "billing", "cart", "crypto", "dates", "email", "export", "forms", "graph", "images", "login", "money", "pages", "parser", "queue", "rates", "retry", "search", "slugs", "tokens"];

export function front(stage: HTMLElement) {
  const lines = stage.querySelector("#lines")!, devices = [...stage.querySelectorAll<HTMLElement>(".dev")];
  // How long a job takes on each, so that the fast ones do more.
  const pace: Record<string, number> = { blue: 1100, green: 1500, yellow: 1250, purple: 3200 }, names: Record<string, string> = { blue: "iphone", green: "laptop", yellow: "ipad", purple: "fridge" };
  let next = 0;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let seen = true;
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; }).observe(stage);
  const show = (d: HTMLElement, file: string) => { d.classList.add("on"); d.querySelector("b")!.textContent = file; d.querySelector("span")!.textContent = "running"; };
  const done = (d: HTMLElement, file: string) => {
    const c = d.dataset.c!, p = document.createElement("p"), who = document.createElement("span");
    who.className = c;
    who.textContent = names[c];
    p.append(`ok  tests/${file}.py`, who);
    lines.append(p);
    while (lines.childElementCount > 6) lines.firstElementChild!.remove();
    d.classList.remove("on");
    d.querySelector("span")!.textContent = "idle";
  };
  devices.forEach(async (d, i) => {
    if (still) { done(d, FILES[next++]); return show(d, FILES[next++]); }
    await new Promise((r) => setTimeout(r, 250 * i));
    for (;;) {
      if (!seen || document.hidden) { await new Promise((r) => setTimeout(r, 400)); continue; }
      const file = FILES[next++ % FILES.length];
      show(d, file);
      await new Promise((r) => setTimeout(r, pace[d.dataset.c!] * (0.7 + Math.random() * 0.6)));
      done(d, file);
      await new Promise((r) => setTimeout(r, 160));
    }
  });
}
