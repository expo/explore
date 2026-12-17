document.addEventListener("DOMContentLoaded", () => {
  const counter = document.querySelector("[data-testid='counter-value']");
  const button = document.querySelector("[data-testid='primary-cta']");
  if (button && counter) {
    let count = 0;
    button.addEventListener("click", () => { count += 1; counter.textContent = String(count); });
  }
  const year = document.querySelector("[data-testid='footer-year']");
  if (year) year.textContent = "2026";
});
