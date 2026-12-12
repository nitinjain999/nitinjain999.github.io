<script lang="ts">
  import { onMount } from 'svelte';

  type Role = {
    title: string;
    company: string;
    short?: string;
    period: string;
    location?: string | null;
    logo: string | null;
    bullets: string[];
  };

  let { roles = [] }: { roles: Role[] } = $props();

  // The server renders every role one after another, so the page reads fine without
  // JavaScript. Once the component hydrates it switches to tabs.
  let enhanced = $state(false);
  let active = $state(0);
  let tabs: HTMLButtonElement[] = [];

  onMount(() => {
    enhanced = true;
  });

  const logoSrc: Record<string, string> = {
    aws:      '/assets/logos/aws.svg',
    ericsson: '/assets/logos/ericsson.svg',
    alcatel:  '/assets/logos/alcatel.svg',
    atg:      '/assets/logos/atg.svg',
  };

  function initials(name: string) {
    return name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  }

  function select(i: number, moveFocus = false) {
    active = (i + roles.length) % roles.length;
    if (moveFocus) tabs[active]?.focus();
  }

  // Arrow keys move between tabs (left/right on the mobile row, up/down in the sidebar).
  function onKeydown(e: KeyboardEvent) {
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = active + 1;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = active - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = roles.length - 1;
    if (next === null) return;
    e.preventDefault();
    select(next, true);
  }
</script>

<div class="md:flex md:gap-10">
  {#if enhanced}
    <div
      role="tablist"
      aria-label="Roles"
      tabindex="-1"
      onkeydown={onKeydown}
      class="tablist flex md:flex-col overflow-x-auto md:overflow-visible md:w-60 flex-shrink-0
             border-b md:border-b-0 md:border-l border-white/10 mb-8 md:mb-0"
    >
      {#each roles as role, i}
        <button
          type="button"
          role="tab"
          id="exp-tab-{i}"
          aria-selected={active === i ? 'true' : 'false'}
          aria-controls="exp-panel-{i}"
          tabindex={active === i ? 0 : -1}
          bind:this={tabs[i]}
          onclick={() => select(i)}
          class="tab flex-shrink-0 text-left px-4 py-3 border-b-2 md:border-b-0 md:border-l-2
                 -mb-px md:mb-0 md:-ml-px transition-colors
                 {active === i
                   ? 'border-cyan text-white'
                   : 'border-transparent text-white/50 hover:text-white/80'}"
        >
          <span class="block text-sm font-medium whitespace-nowrap md:whitespace-normal">
            <span class="md:hidden">{role.short ?? role.company}</span>
            <span class="hidden md:inline">{role.company}</span>
          </span>
          <span class="block text-xs font-mono text-white/40 mt-0.5 whitespace-nowrap">{role.period}</span>
        </button>
      {/each}
    </div>
  {/if}

  <div class="flex-1 min-w-0 {enhanced ? '' : 'space-y-14'}">
    {#each roles as role, i}
      <article
        id="exp-panel-{i}"
        role={enhanced ? 'tabpanel' : undefined}
        aria-labelledby={enhanced ? `exp-tab-${i}` : undefined}
        tabindex={enhanced ? 0 : undefined}
        hidden={enhanced && active !== i}
      >
        <div class="flex items-start gap-4 mb-6">
          {#if role.logo && logoSrc[role.logo]}
            <span class="w-12 h-12 flex-shrink-0 rounded-lg border border-white/10 bg-white/[0.03] p-2 flex items-center justify-center">
              <img src={logoSrc[role.logo]} alt="" class="max-w-full max-h-full object-contain" />
            </span>
          {:else}
            <span aria-hidden="true"
                  class="w-12 h-12 flex-shrink-0 rounded-lg border border-white/10 bg-white/[0.03]
                         flex items-center justify-center font-mono text-sm text-white/60">
              {initials(role.short ?? role.company)}
            </span>
          {/if}
          <div class="min-w-0">
            <h3 class="text-lg md:text-xl font-semibold text-white leading-snug">{role.title}</h3>
            <p class="text-cyan text-sm font-medium mt-1">{role.company}</p>
            <p class="text-white/45 text-xs font-mono mt-1">
              {role.period}{#if role.location} · {role.location}{/if}
            </p>
          </div>
        </div>
        <ul class="space-y-3 max-w-3xl">
          {#each role.bullets as bullet}
            <li class="flex gap-3 text-white/70 text-[15px] leading-relaxed">
              <span aria-hidden="true" class="mt-[0.65em] w-1.5 h-1.5 rounded-full bg-cyan/70 flex-shrink-0"></span>
              <span>{bullet}</span>
            </li>
          {/each}
        </ul>
      </article>
    {/each}
  </div>
</div>

<style>
  /* Keep the focus ring inside the scrollable tab row so it is not clipped. */
  .tab:focus-visible {
    outline-offset: -2px;
  }
  .tablist:focus-visible {
    outline: none;
  }
  .tablist {
    scrollbar-width: none;
  }
  .tablist::-webkit-scrollbar {
    display: none;
  }
</style>
