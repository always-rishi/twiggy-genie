export default function BrandLogo({ size = "md" }: { size?: "sm" | "md" }) {
  const iconBox = size === "sm" ? 32 : 36;
  const svgSize = size === "sm" ? 20 : 24;
  return (
    <span className={`brand-lockup brand-${size}`}>
      <span className="brand-icon" style={{ width: iconBox, height: iconBox }}>
        <svg
          width={svgSize}
          height={svgSize}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <path d="M4.5 17.5H19.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M6 17.5C6 13.4 8.7 10.2 12 10.2C14.7 10.2 17.1 12.2 17.8 15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M12 10.2C12 8.1 13.6 7.3 14.8 6.4C15.9 5.6 16.2 4.3 15.5 3.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M18.5 5.5L19.1 7L20.6 7.6L19.1 8.2L18.5 9.7L17.9 8.2L16.4 7.6L17.9 7L18.5 5.5Z" fill="currentColor" />
        </svg>
      </span>
      <span className="brand-wordmark">Twiggy Genie</span>
      <span className="brand-ai-pill">AI</span>
    </span>
  );
}
