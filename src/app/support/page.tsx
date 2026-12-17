import type { Metadata } from "next";
import { FiArrowUpRight } from "react-icons/fi";

export const metadata: Metadata = {
  title: "Support Hackdex",
  description: "How optional contributions help cover Hackdex's hosting bills.",
  alternates: {
    canonical: "/support",
  },
};

const KOFI_URL = "https://ko-fi.com/te_on";
const GITHUB_URL = "https://github.com/Hackdex-App/hackdex-website";

/**
 * Explains what contributions pay for, then sends people to Ko-fi.
 * Costs and the current goal live only on Ko-fi, so this page never shows figures and never needs updating when bills change.
 */
export default function SupportPage() {
  return (
    // Plain page, no card: it reads as a short note. max-w-xl keeps lines readable on wide screens.
    <div className="mx-auto w-full max-w-xl px-6 py-10 sm:py-16">
      <h1 className="font-display text-[28px] leading-[1.1] md:text-[32px]">Support Hackdex</h1>
      <p className="mt-4 text-sm text-text-2">
        Hackdex is free, and I run it in my spare time. Contributions go toward hosting the site. They never unlock
        patches, downloads, or features.
      </p>
      <p className="mt-2.5 text-sm text-text-2">
        Hosting covers the web server, the database, and storage for patch files. I post each month&apos;s bills and the
        current goal on Ko-fi, so the numbers stay in one place.
      </p>
      <a
        href={KOFI_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="group mt-5 inline-flex h-10 items-center gap-2 rounded-control bg-accent-deep px-[18px] text-sm font-semibold text-white transition-[background-color,transform] duration-150 hover:bg-accent-hover active:scale-[.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
      >
        See costs on Ko-fi
        <FiArrowUpRight aria-hidden className="h-4 w-4 transition-transform duration-200 ease-out group-hover:-translate-y-px group-hover:translate-x-px motion-reduce:transition-none" />
      </a>
      <p className="mt-5 text-[13px] text-text-3">
        Not in a position to give? Sharing Hackdex or{" "}
        <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="text-link-hd">
          contributing code
        </a>{" "}
        helps too.
      </p>
    </div>
  );
}
