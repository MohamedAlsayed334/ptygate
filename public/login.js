const params = new URLSearchParams(location.search);
const errEl = document.getElementById("err");
const form = document.getElementById("login-form");
const returnToInput = document.getElementById("returnTo");
const tokenInput = document.getElementById("token");

const rawReturn = params.get("returnTo");
if (rawReturn && rawReturn.startsWith("/") && !rawReturn.startsWith("//") && !rawReturn.startsWith("/\\")) {
  returnToInput.value = rawReturn;
}

if (params.has("error")) {
  errEl.style.display = "block";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errEl.style.display = "none";
  try {
    const body = new URLSearchParams({
      token: tokenInput.value,
      returnTo: returnToInput.value,
    });
    const res = await fetch("/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      location.replace(data.redirectTo || "/");
      return;
    }
    errEl.textContent = data.error || "Invalid token. Try again.";
    errEl.style.display = "block";
    tokenInput.select();
  } catch {
    form.submit();
  }
});
