const annotations = [
  { label: 'Working copies', x: '3%', y: '27%' },
  { label: 'Folder tree', x: '21%', y: '38%' },
  { label: 'Update and commit', x: '72%', y: '10%' },
  { label: 'File status', x: '74%', y: '66%' },
];

export function AnnotatedScreenshot() {
  return (
    <div className="reveal reveal-6 app-shot-glow relative">
      <div className="app-shot relative">
        <img
          src="/screenshots/shellysvn-app.png"
          alt="ShellySVN showing modified and unversioned files in the Atlas working copy"
          width={1440}
          height={900}
          loading="eager"
        />
        <div className="pointer-events-none absolute inset-0 hidden md:block">
          {annotations.map((annotation, idx) => (
            <span
              key={annotation.label}
              className="annotation"
              style={{
                left: annotation.x,
                top: annotation.y,
                opacity: 0,
                animation: `float-in 0.6s ease forwards`,
                animationDelay: `${600 + idx * 150}ms`,
                ['--float-opacity' as never]: 1,
              }}
            >
              <span className="annotation-dot" aria-hidden />
              {annotation.label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
