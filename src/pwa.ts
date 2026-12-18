interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}
interface PwaOptions {
  beforeUpdate(): boolean | Promise<boolean>;
  notify(message: string): void;
  showInstallHelp(message: string): void;
}
const installIcon =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>';
const refreshIcon =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 8a8 8 0 1 0 0 8M20 3v6h-6"/></svg>';
export function setupPwa(options: PwaOptions) {
  const controls = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-pwa]"),
  );
  const standalone = window.matchMedia("(display-mode: standalone)");
  const installedKey = "quatre-couronnes-installed";
  let installed =
    standalone.matches ||
    !!(navigator as Navigator & { standalone?: boolean }).standalone;
  try {
    installed ||= localStorage.getItem(installedKey) === "yes";
  } catch {
    /* Private browsing still supports standalone detection. */
  }
  let prompt: InstallPrompt | undefined;
  let registration: ServiceWorkerRegistration | undefined;
  const pageVersion = document.querySelector<HTMLMetaElement>(
    'meta[name="app-version"]',
  )?.content;
  type Update = { worker: ServiceWorker; reloadOnly: boolean };
  let pending: Update | undefined;
  let advertisedUpdate = false;
  let inspection = 0;
  let reloading = false;
  const versions = new WeakMap<ServiceWorker, Promise<string | undefined>>();
  const promoted = new WeakSet<ServiceWorker>();
  let applying = false;
  let checking = false;
  function remember() {
    installed = true;
    try {
      localStorage.setItem(installedKey, "yes");
    } catch {
      /* Optional preference. */
    }
    render();
  }
  function render() {
    const update = !!pending;
    if (update) advertisedUpdate = true;
    const refresh = installed || update;
    const label = applying
      ? "Installation…"
      : checking
        ? "Recherche…"
        : update
          ? "Mise à jour disponible"
          : refresh
            ? "Vérifier les mises à jour"
            : "Installer le jeu";
    for (const button of controls) {
      button.innerHTML = `${refresh ? refreshIcon : installIcon}<span>${label}</span>`;
      button.title = label;
      button.setAttribute("aria-label", label);
      button.classList.toggle("update-ready", update);
      button.disabled = checking || applying;
    }
  }
  function versionOf(worker: ServiceWorker) {
    let answer = versions.get(worker);
    if (!answer) {
      answer = new Promise<string | undefined>((resolve) => {
        const channel = new MessageChannel();
        const finish = (version?: string) => {
          window.clearTimeout(timer);
          channel.port1.close();
          channel.port2.close();
          resolve(version);
        };
        // Older versions do not answer this message. They remain installable.
        const timer = window.setTimeout(() => finish(), 1200);
        channel.port1.onmessage = (event) =>
          finish(
            typeof event.data?.version === "string"
              ? event.data.version
              : undefined,
          );
        try {
          worker.postMessage({ type: "GET_VERSION" }, [channel.port2]);
        } catch {
          finish();
        }
      });
      versions.set(worker, answer);
    }
    return answer;
  }
  async function findUpdate(): Promise<Update | undefined> {
    const waiting = registration?.waiting;
    if (waiting?.state === "installed") {
      const version = await versionOf(waiting);
      if (waiting.state === "installed" && registration?.waiting === waiting) {
        if (pageVersion && version === pageVersion) {
          // Some browsers offer another worker for the same files. Settle its
          // lifecycle without advertising an update or reloading the same game.
          if (!promoted.has(waiting)) {
            promoted.add(waiting);
            waiting.postMessage({ type: "APPLY_UPDATE" });
          }
          return;
        } else return { worker: waiting, reloadOnly: false };
      }
    }
    if (waiting && promoted.has(waiting) && waiting.state !== "redundant")
      return;
    // Another tab can activate the update while this page still runs old code.
    const active = registration?.active;
    if (
      pageVersion &&
      navigator.serviceWorker.controller &&
      active?.state === "activated"
    ) {
      const version = await versionOf(active);
      if (version && version !== pageVersion && registration?.active === active)
        return { worker: active, reloadOnly: true };
    }
  }
  async function inspectUpdate(announce = false) {
    const ticket = ++inspection;
    const update = await findUpdate();
    if (ticket !== inspection) return pending;
    const hadUpdate = !!pending;
    pending = update;
    render();
    if (announce && update && !hadUpdate)
      options.notify("Une mise à jour est disponible : utilisez le bouton ↻.");
    return update;
  }
  function reload() {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  }
  function activate(worker: ServiceWorker) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        window.clearTimeout(timer);
        worker.removeEventListener("statechange", changed);
        navigator.serviceWorker.removeEventListener(
          "controllerchange",
          changed,
        );
        if (error) reject(error);
        else resolve();
      };
      const changed = () => {
        if (worker.state === "activated") finish();
        else if (worker.state === "redundant")
          finish(new Error("Update replaced"));
      };
      const timer = window.setTimeout(() => {
        if (worker.state === "activated") finish();
        else finish(new Error("Activation timed out"));
      }, 10000);
      worker.addEventListener("statechange", changed);
      navigator.serviceWorker.addEventListener("controllerchange", changed);
      try {
        worker.postMessage({ type: "APPLY_UPDATE" });
        changed();
      } catch {
        finish(new Error("Activation failed"));
      }
    });
  }
  async function updateGame() {
    if (checking || applying) return;
    if (!registration)
      return options.notify(
        "La recherche de mises à jour est indisponible pour le moment.",
      );
    checking = true;
    render();
    try {
      if (navigator.onLine) {
        try {
          await registration.update();
        } catch (error) {
          // An already cached update can be applied even if the network fails.
          if (!registration.waiting && !pending) throw error;
        }
        const worker = registration.installing;
        if (worker && worker.state === "installing")
          await new Promise<void>((resolve, reject) => {
            const finish = (error?: Error) => {
              window.clearTimeout(timer);
              worker.removeEventListener("statechange", changed);
              if (error) reject(error);
              else resolve();
            };
            const changed = () => {
              if (worker.state === "redundant")
                finish(new Error("Install failed"));
              else if (worker.state !== "installing") finish();
            };
            const timer = window.setTimeout(
              () => finish(new Error("Install timed out")),
              30000,
            );
            worker.addEventListener("statechange", changed);
            changed();
          });
      }
      let update = await inspectUpdate();
      if (!update)
        return options.notify(
          navigator.onLine
            ? "Le jeu est à jour."
            : "Vous êtes hors connexion. Le jeu installé reste jouable.",
        );
      if (!(await options.beforeUpdate())) return;
      // Saving may take time: the waiting worker may have activated elsewhere.
      update = await inspectUpdate();
      if (!update) return options.notify("Le jeu est à jour.");
      applying = true;
      checking = false;
      render();
      options.notify("Chargement de la mise à jour…");
      if (!update.reloadOnly) await activate(update.worker);
      reload();
    } catch {
      applying = false;
      options.notify(
        "La mise à jour n’a pas pu être terminée. Réessayez avec une connexion.",
      );
    } finally {
      checking = false;
      render();
    }
  }
  for (const button of controls)
    button.onclick = async () => {
      if (installed || advertisedUpdate || pending || registration?.waiting)
        return updateGame();
      if (prompt) {
        const request = prompt;
        prompt = undefined;
        await request.prompt();
        if ((await request.userChoice).outcome === "accepted") remember();
        render();
      } else {
        const ios =
          /iPhone|iPad|iPod/.test(navigator.userAgent) ||
          (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
        options.showInstallHelp(
          ios
            ? "Dans Safari, ouvrez Partager, puis « Sur l’écran d’accueil ». Lancez ensuite le jeu depuis son icône."
            : "Dans le menu de votre navigateur, choisissez « Installer cette application » ou « Ajouter au Dock ». Si cette option n’est pas proposée, utilisez Chrome, Edge ou Safari. Le bouton d’installation directe apparaît dès que le navigateur le permet.",
        );
      }
    };
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    prompt = event as InstallPrompt;
    render();
  });
  window.addEventListener("appinstalled", () => {
    prompt = undefined;
    remember();
    options.notify(
      "Le jeu est installé. Le bouton ↻ servira aux mises à jour.",
    );
  });
  standalone.addEventListener("change", () => {
    if (standalone.matches) remember();
  });
  render();
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    void inspectUpdate();
  });
  navigator.serviceWorker
    .register(new URL("sw.js", document.baseURI), { updateViaCache: "none" })
    .then((reg) => {
      registration = reg;
      if (installed) remember();
      void inspectUpdate();
      function watch(worker: ServiceWorker | null) {
        worker?.addEventListener("statechange", () => {
          if (worker.state !== "installing") void inspectUpdate(true);
        });
      }
      watch(reg.installing);
      reg.addEventListener("updatefound", () => watch(reg.installing));
      const check = () => {
        if (checking || applying) return;
        void reg
          .update()
          .then(() => inspectUpdate())
          .catch(() => {});
      };
      window.addEventListener("online", check);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") check();
      });
    })
    .catch(() =>
      options.notify(
        "L’installation hors connexion est indisponible dans ce navigateur.",
      ),
    );
}
