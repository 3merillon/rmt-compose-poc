import { defineConfig } from 'vitepress'

const SITE_URL = 'https://docs.rmt.world'
const APP_URL = 'https://rmt.world/'
const DEFAULT_DESCRIPTION = 'Official documentation for Relative Music Theory (RMT) and RMT Compose — a free open-source Just Intonation and microtonal composition studio using exact pitch and time ratios.'
const OG_IMAGE = 'https://docs.rmt.world/img/workspace-overview.png'

const SECTION_LABELS: Record<string, string> = {
  'getting-started': 'Getting Started',
  'user-guide': 'User Guide',
  'tutorials': 'Tutorials',
  'reference': 'Reference',
  'developer': 'Developer Guide',
  'interface': 'Interface',
  'notes': 'Working with Notes',
  'tuning': 'Tuning Systems',
  'modules': 'Modules',
  'playback': 'Playback',
  'beginner': 'Beginner',
  'intermediate': 'Intermediate',
  'advanced': 'Advanced',
  'workflows': 'Workflows',
  'expressions': 'Expressions',
  'properties': 'Note Properties',
  'architecture': 'Architecture',
  'core': 'Core Systems',
  'rendering': 'Rendering',
  'audio': 'Audio',
  'api': 'API Reference',
  'contributing': 'Contributing',
}

export default defineConfig({
  lang: 'en-US',
  title: 'Relative Music Theory — RMT Compose',
  titleTemplate: ':title | Relative Music Theory — RMT Compose',
  description: DEFAULT_DESCRIPTION,

  // Dead links fail the build. Every page here is expected to exist — if a link
  // breaks, we want to know at build time, not from a reader.
  ignoreDeadLinks: false,

  // Sitemap for Google indexing
  sitemap: {
    hostname: SITE_URL
  },

  head: [
    ['link', { rel: 'icon', href: '/favicon.ico' }],
    ['meta', { name: 'author', content: 'Cyril Monkewitz' }],
    ['meta', { name: 'robots', content: 'index, follow, max-image-preview:large, max-snippet:-1' }],
    ['meta', { property: 'og:site_name', content: 'Relative Music Theory — RMT Compose Docs' }],
    ['meta', { property: 'og:locale', content: 'en_US' }],
    ['meta', { property: 'og:image', content: OG_IMAGE }],
    ['meta', { property: 'og:image:width', content: '1640' }],
    ['meta', { property: 'og:image:height', content: '1100' }],
    ['meta', { property: 'og:image:alt', content: 'RMT Compose workspace showing a Relative Music Theory score with exact ratio labels' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: OG_IMAGE }],
  ],

  transformPageData(pageData) {
    if (pageData.isNotFound) return
    const isHome = pageData.relativePath === 'index.md'
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '.html')
    const url = new URL(path, `${SITE_URL}/`).href
    const rawTitle = (pageData.frontmatter.title as string | undefined) || pageData.title || 'RMT Compose Documentation'
    const pageTitle = isHome
      ? 'Relative Music Theory (RMT) — RMT Compose Documentation'
      : `${rawTitle} | Relative Music Theory — RMT Compose`
    const segments = pageData.relativePath.replace(/(^|\/)index\.md$/, '').replace(/\.md$/, '').split('/').filter(Boolean)
    const sectionName = segments.length > 1
      ? (SECTION_LABELS[segments[0]] ?? segments[0].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()))
      : 'Documentation'
    const fmDesc = typeof pageData.frontmatter.description === 'string' ? pageData.frontmatter.description.trim() : ''
    const rawDesc = typeof pageData.description === 'string' ? pageData.description.trim() : ''
    const hasUniqueDesc = Boolean(fmDesc) || (Boolean(rawDesc) && rawDesc !== DEFAULT_DESCRIPTION)
    const description = fmDesc || (hasUniqueDesc
      ? rawDesc
      : isHome
        ? DEFAULT_DESCRIPTION
        : `${rawTitle} — ${sectionName} guide for Relative Music Theory (RMT) and RMT Compose, the ratio-based Just Intonation and microtonal browser DAW.`)
    pageData.description = description
    const breadcrumbItems: Array<{ '@type': string; position: number; name: string; item: string }> = [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_URL}/` },
    ]
    segments.forEach((seg, idx) => {
      const isLast = idx === segments.length - 1
      const itemUrl = isLast ? url : `${SITE_URL}/${segments.slice(0, idx + 1).join('/')}/`
      const label = isLast ? rawTitle : (SECTION_LABELS[seg] ?? seg.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()))
      breadcrumbItems.push({ '@type': 'ListItem', position: idx + 2, name: label, item: itemUrl })
    })

    const jsonLd = isHome
      ? {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'WebSite',
              name: 'Relative Music Theory — RMT Compose Documentation',
              alternateName: ['RMT Compose Docs', 'Relative Music Theory Docs'],
              url: `${SITE_URL}/`,
              description,
              inLanguage: 'en-US',
            },
            {
              '@type': 'SoftwareApplication',
              name: 'RMT Compose',
              alternateName: 'Relative Music Theory Compose',
              url: APP_URL,
              applicationCategory: 'MultimediaApplication',
              operatingSystem: 'Any (WebGL2 & Web Audio browser)',
              isAccessibleForFree: true,
              screenshot: OG_IMAGE,
              author: { '@type': 'Person', name: 'Cyril Monkewitz', sameAs: ['https://github.com/3merillon/rmt-compose-poc'] },
              offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
            },
          ],
        }
      : {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'TechArticle',
              headline: rawTitle,
              description,
              url,
              image: OG_IMAGE,
              inLanguage: 'en-US',
              ...(pageData.lastUpdated ? { dateModified: new Date(pageData.lastUpdated).toISOString() } : {}),
              author: { '@type': 'Person', name: 'Cyril Monkewitz' },
              publisher: { '@type': 'Person', name: 'Cyril Monkewitz', url: APP_URL },
              mainEntityOfPage: { '@type': 'WebPage', '@id': url },
              about: { '@type': 'Thing', name: 'Relative Music Theory', url: `${SITE_URL}/relative-music-theory.html` },
            },
            {
              '@type': 'BreadcrumbList',
              itemListElement: breadcrumbItems,
            },
            ...(pageData.relativePath === 'relative-music-theory.md'
              ? [{
                  '@type': 'FAQPage',
                  '@id': `${url}#faq`,
                  mainEntity: [
                    {
                      '@type': 'Question',
                      name: 'What is Relative Music Theory (RMT)?',
                      acceptedAnswer: { '@type': 'Answer', text: 'Relative Music Theory (RMT) represents every note in a composition through exact symbolic dependencies on other notes—for pitch (frequency ratios such as 3/2, 5/4, or 2^(7/12)), start time, and duration—instead of locking notes to a fixed absolute grid.' },
                    },
                    {
                      '@type': 'Question',
                      name: 'How is RMT Compose different from 12-TET piano-roll DAWs?',
                      acceptedAnswer: { '@type': 'Answer', text: 'Traditional piano-roll DAWs quantize harmony to 12 equal semitones per octave and represent time separately from tuning. RMT Compose stores a live dependency graph evaluated with exact arithmetic for pure Just Intonation, adaptive tuning chains, commas, Bohlen–Pierce, custom EDOs, and 12-TET.' },
                    },
                    {
                      '@type': 'Question',
                      name: 'What intervals, chords, and progressions are built into RMT Compose?',
                      acceptedAnswer: { '@type': 'Answer', text: 'The Library Browser ships with 249 classified intervals, 60 parametric chord shapes, and 118 cadences and progressions compiled live into 5-limit JI, 7-limit JI, Pythagorean, or exact 12-TET expressions.' },
                    },
                    {
                      '@type': 'Question',
                      name: 'Which audio and DAW file formats can RMT Compose export and import?',
                      acceptedAnswer: { '@type': 'Answer', text: 'RMT Compose exports 16/24/32-bit studio WAV mixes and multi-track WAV stems, MIDI, MPE, MIDI 2.0 UMP (SMF2CLIP), Scala (.scl/.kbm), AnaMark (.tun), MTS SysEx (.syx), DAWproject, and MusicXML 4.0, and imports MIDI/MPE, Scala tunings, and local SFZ/SF2 instruments.' },
                    },
                    {
                      '@type': 'Question',
                      name: 'Is RMT Compose free and open source?',
                      acceptedAnswer: { '@type': 'Answer', text: 'Yes. RMT Compose is free to run in any modern WebGL2 and Web Audio browser on desktop or mobile and is released under the MIT License.' },
                    },
                  ],
                }]
              : []),
          ],
        }

    pageData.frontmatter.head = [
      ...(pageData.frontmatter.head ?? []),
      ['link', { rel: 'canonical', href: url }],
      ['meta', { property: 'og:type', content: isHome ? 'website' : 'article' }],
      ['meta', { property: 'og:url', content: url }],
      ['meta', { property: 'og:title', content: pageTitle }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { name: 'twitter:title', content: pageTitle }],
      ['meta', { name: 'twitter:description', content: description }],
      ['script', { type: 'application/ld+json' }, JSON.stringify(jsonLd).replace(/</g, '\\u003c')],
    ]
  },

  themeConfig: {
    //logo: '/logo.svg',
    siteTitle: 'RMT Compose',

    nav: [
      { text: 'Getting Started', link: '/getting-started/' },
      { text: 'User Guide', link: '/user-guide/' },
      { text: 'Tutorials', link: '/tutorials/' },
      { text: 'Reference', link: '/reference/' },
      { text: 'Developer', link: '/developer/' },
      { text: 'What is RMT?', link: '/relative-music-theory' },
      { text: 'App', link: 'https://rmt.world/', target: '_blank' },
      { text: '❤️ Donate', link: 'https://buy.stripe.com/7sYeV7aW70eG75I9N6bAs00', target: '_blank' }
    ],

    sidebar: {
      '/getting-started/': [
        {
          text: 'Getting Started',
          items: [
            { text: 'Introduction', link: '/getting-started/' },
            { text: 'What is Relative Music Theory?', link: '/relative-music-theory' },
            { text: 'v3 Studio Guide', link: '/v3-guide' },
            { text: 'Release Notes (v3 & v2)', link: '/release-notes' },
            { text: 'Installation', link: '/getting-started/installation' },
            { text: 'First Composition', link: '/getting-started/first-composition' },
            { text: 'Core Concepts', link: '/getting-started/concepts' }
          ]
        }
      ],
      '/user-guide/': [
        {
          text: 'Interface',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/user-guide/' },
            { text: 'Workspace', link: '/user-guide/interface/workspace' },
            { text: 'Top Bar', link: '/user-guide/interface/top-bar' },
            { text: 'Module Bar', link: '/user-guide/interface/module-bar' },
            { text: 'Note Widget', link: '/user-guide/interface/variable-widget' },
            { text: 'Settings', link: '/user-guide/interface/settings' },
            { text: 'Themes & Appearance', link: '/user-guide/interface/themes' },
            { text: 'Keyboard Shortcuts', link: '/user-guide/interface/keyboard-shortcuts' },
            { text: 'Mobile', link: '/user-guide/interface/mobile' }
          ]
        },
        {
          text: 'Working with Notes',
          collapsed: false,
          items: [
            { text: 'Creating Notes', link: '/user-guide/notes/creating-notes' },
            { text: 'Editing Notes', link: '/user-guide/notes/editing-notes' },
            { text: 'Selection & Group Editing', link: '/user-guide/notes/selection' },
            { text: 'Transposing with Arrows', link: '/user-guide/notes/transposing' },
            { text: 'Expressions', link: '/user-guide/notes/expressions' },
            { text: 'Dependencies', link: '/user-guide/notes/dependencies' }
          ]
        },
        {
          text: 'Tuning Systems',
          collapsed: false,
          items: [
            { text: 'Pure Ratios', link: '/user-guide/tuning/ratios' },
            { text: 'Equal Temperament', link: '/user-guide/tuning/equal-temperament' },
            { text: '12-TET', link: '/user-guide/tuning/12-tet' },
            { text: '19-TET', link: '/user-guide/tuning/19-tet' },
            { text: '31-TET', link: '/user-guide/tuning/31-tet' },
            { text: 'Bohlen-Pierce', link: '/user-guide/tuning/bohlen-pierce' },
            { text: 'Custom TET', link: '/user-guide/tuning/custom-tet' }
          ]
        },
        {
          text: 'Modules',
          collapsed: false,
          items: [
            { text: 'The Module Library', link: '/user-guide/modules/module-library' },
            { text: 'Loading Modules', link: '/user-guide/modules/loading-modules' },
            { text: 'Saving Modules', link: '/user-guide/modules/saving-modules' },
            { text: 'Exporting MIDI', link: '/user-guide/modules/exporting-midi' },
            { text: 'Creating Modules', link: '/user-guide/modules/creating-modules' },
            { text: 'Module Format', link: '/user-guide/modules/module-format' }
          ]
        },
        {
          text: 'Playback',
          collapsed: false,
          items: [
            { text: 'Transport Controls', link: '/user-guide/playback/transport' },
            { text: 'Playhead Tracking', link: '/user-guide/playback/tracking' },
            { text: 'Instruments', link: '/user-guide/playback/instruments' },
            { text: 'Audio & Reverb', link: '/user-guide/playback/audio' }
          ]
        }
      ],
      '/tutorials/': [
        {
          text: 'Beginner',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/tutorials/' },
            { text: 'Build a Major Scale', link: '/tutorials/beginner/major-scale' },
            { text: 'Create a Major Triad', link: '/tutorials/beginner/major-triad' },
            { text: 'Add Rhythm', link: '/tutorials/beginner/rhythm' }
          ]
        },
        {
          text: 'Intermediate',
          collapsed: false,
          items: [
            { text: 'Intermediate overview', link: '/tutorials/intermediate/' },
            { text: 'Note Dependencies', link: '/tutorials/intermediate/dependencies' },
            { text: 'Octave Manipulation', link: '/tutorials/intermediate/octaves' },
            { text: 'Working with Measures', link: '/tutorials/intermediate/measures' }
          ]
        },
        {
          text: 'Advanced',
          collapsed: false,
          items: [
            { text: 'Advanced overview', link: '/tutorials/advanced/' },
            { text: 'Microtonal Composition', link: '/tutorials/advanced/microtonal' },
            { text: 'Understanding SymbolicPower', link: '/tutorials/advanced/symbolic-power' },
            { text: 'Complex Dependencies', link: '/tutorials/advanced/complex-dependencies' }
          ]
        },
        {
          text: 'Workflows',
          collapsed: false,
          items: [
            { text: 'Workflow overview', link: '/tutorials/workflows/' },
            { text: 'Read the canon and its cadences', link: '/tutorials/workflows/canon-and-cadences' },
            { text: 'Building a Module Library', link: '/tutorials/workflows/module-library' },
            { text: 'Exploring Intervals', link: '/tutorials/workflows/intervals' },
            { text: 'Microtonal Experiments', link: '/tutorials/workflows/microtonal-experiments' }
          ]
        }
      ],
      '/reference/': [
        {
          text: 'Expression Language',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/reference/' },
            { text: 'Syntax', link: '/reference/expressions/syntax' },
            { text: 'Fraction API', link: '/reference/expressions/fraction-api' },
            { text: 'Module API', link: '/reference/expressions/module-api' },
            { text: 'Operators', link: '/reference/expressions/operators' }
          ]
        },
        {
          text: 'Note Properties',
          collapsed: false,
          items: [
            { text: 'frequency', link: '/reference/properties/frequency' },
            { text: 'startTime', link: '/reference/properties/start-time' },
            { text: 'duration', link: '/reference/properties/duration' }
          ]
        },
        {
          text: 'Interpretation',
          collapsed: false,
          items: [
            { text: 'amplitude', link: '/reference/properties/amplitude' },
            { text: 'attack / release', link: '/reference/properties/attack-release' }
          ]
        },
        {
          text: 'Other',
          collapsed: false,
          items: [
            { text: 'Module JSON Schema', link: '/reference/module-schema' },
            { text: 'Settings Reference', link: '/reference/settings-reference' },
            { text: 'Glossary', link: '/reference/glossary' }
          ]
        }
      ],
      '/developer/': [
        {
          text: 'Architecture',
          collapsed: false,
          items: [
            { text: 'Overview', link: '/developer/' },
            { text: 'System Architecture', link: '/developer/architecture/overview' },
            { text: 'Data Flow', link: '/developer/architecture/data-flow' },
            { text: 'Module System', link: '/developer/architecture/module-system' },
            { text: 'Rendering Pipeline', link: '/developer/architecture/rendering' }
          ]
        },
        {
          text: 'Core Systems',
          collapsed: false,
          items: [
            { text: 'Expression Compiler', link: '/developer/core/expression-compiler' },
            { text: 'Binary Evaluator', link: '/developer/core/binary-evaluator' },
            { text: 'Dependency Graph', link: '/developer/core/dependency-graph' },
            { text: 'Exact Values', link: '/developer/core/symbolic-power' }
          ]
        },
        {
          text: 'Rendering',
          collapsed: false,
          items: [
            { text: 'WebGL2 Renderer', link: '/developer/rendering/webgl2-renderer' },
            { text: 'Camera Controller', link: '/developer/rendering/camera-controller' },
            { text: 'Picking', link: '/developer/rendering/picking' }
          ]
        },
        {
          text: 'Audio',
          collapsed: false,
          items: [
            { text: 'Audio Engine', link: '/developer/audio/audio-engine' },
            { text: 'Signal Graph', link: '/developer/audio/audio-graph' },
            { text: 'Reverb', link: '/developer/audio/reverb' },
            { text: 'Instruments', link: '/developer/audio/instruments' },
            { text: 'Streaming Scheduler', link: '/developer/audio/streaming' }
          ]
        },
        {
          text: 'Deep Dives',
          collapsed: false,
          items: [
            { text: 'Performance', link: '/developer/performance' },
            { text: 'Theming', link: '/developer/theming' }
          ]
        },
        {
          text: 'API Reference',
          collapsed: false,
          items: [
            { text: 'Module Class', link: '/developer/api/module' },
            { text: 'Note Class', link: '/developer/api/note' },
            { text: 'BinaryExpression', link: '/developer/api/binary-expression' },
            { text: 'EventBus', link: '/developer/api/event-bus' },
            { text: 'MIDI Export', link: '/developer/api/midi-export' }
          ]
        },
        {
          text: 'Contributing',
          collapsed: false,
          items: [
            { text: 'Development Setup', link: '/developer/contributing/setup' },
            { text: 'Build & Deploy', link: '/developer/contributing/build-and-deploy' },
            { text: 'Code Style', link: '/developer/contributing/code-style' },
            { text: 'Pull Requests', link: '/developer/contributing/pull-requests' }
          ]
        }
      ]
    },

    search: {
      provider: 'local',
      options: {
        detailedView: true
      }
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/3merillon/rmt-compose-poc' }
    ],

    footer: {
      message: 'Released under the MIT License',
      copyright: 'Copyright 2026-present Cyril Monkewitz'
    },

    editLink: {
      pattern: 'https://github.com/3merillon/rmt-compose-poc/edit/main/docs/:path',
      text: 'Edit this page on GitHub'
    },

    lastUpdated: {
      text: 'Updated at',
      formatOptions: {
        dateStyle: 'medium',
        timeStyle: 'short'
      }
    }
  },

  markdown: {
    theme: {
      light: 'github-light',
      dark: 'github-dark'
    },
    lineNumbers: true
  },

  vite: {
    // Ensure proper resolution of Vue components
    resolve: {
      alias: {
        '@': '/docs/.vitepress/theme'
      }
    }
  }
})
