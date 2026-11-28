import './style.css';
import { registerSW } from 'virtual:pwa-register';

registerSW({ immediate: true });

const root = document.querySelector<HTMLElement>('#app');
if (root) {
  root.innerHTML = `
    <section class="shell-card" aria-label="SunSpot">
      <h1 class="shell-title">&#9728; SunSpot</h1>
      <p class="shell-copy">How much sun does this spot get? Phase 0 skeleton ready.</p>
    </section>
  `;
}
