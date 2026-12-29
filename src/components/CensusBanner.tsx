"use client";

import React from "react";
import { FiArrowUpRight, FiX } from "react-icons/fi";
import { MdHowToVote } from "react-icons/md";
import { CENSUS_STORAGE_KEY } from "@/utils/initScripts";

/**
 * Strip above the header on every page asking for pokeemerald-expansion census responses.
 * Always rendered, but only visible while censusInitScript has marked <html>. Dismissing
 * collapses it and hides it on this device for good. Safe to delete after January 20, 2027.
 */
export default function CensusBanner() {
  const [dismissed, setDismissed] = React.useState(false);

  function dismiss() {
    setDismissed(true);
    try {
      localStorage.setItem(CENSUS_STORAGE_KEY, "1");
    } catch {
      // Private browsing: it just comes back next visit.
    }
  }

  return (
    <div
      className={`census-banner grid transition-[grid-template-rows,opacity,visibility] duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none ${
        dismissed ? "invisible grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]"
      }`}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="border-b border-[color-mix(in_srgb,var(--rose)_22%,var(--line))] bg-[color-mix(in_srgb,var(--rose)_8%,var(--surface))]">
          <div className="mx-auto flex max-w-[1164px] items-center gap-2.5 py-1.5 pl-6 pr-3 text-[13.5px] leading-normal md:pr-4">
            <MdHowToVote aria-hidden className="h-[18px] w-[18px] flex-none text-accent-text" />
            <p className="min-w-0 flex-1 text-pretty">
              Help{" "}
              <a href="https://github.com/rh-hideout/pokeemerald-expansion" target="_blank" rel="noopener noreferrer" className="group rounded-[4px]">
                <code className="whitespace-nowrap rounded-[4px] bg-text/10 px-[5px] py-px font-mono text-[12.5px] underline decoration-current/45 underline-offset-3 transition-colors group-hover:bg-text/20 group-hover:decoration-current">pokeemerald-expansion</code>
              </a>{" "}
              learn more about users and players by filling out the{" "}
              <span className="whitespace-nowrap">
                <a
                  href="https://www.jotform.com/form/263309107103042"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="group rounded-[3px] font-bold text-accent-text underline decoration-current/45 underline-offset-3 transition-colors hover:decoration-current"
                >
                  2026 Census
                  <FiArrowUpRight aria-hidden className="ml-0.5 inline-block h-3.5 w-3.5 align-[-2px] transition-transform duration-150 ease-out group-hover:-translate-y-0.5 group-hover:translate-x-0.5 motion-reduce:transition-none" />
                </a>
                !
              </span>
            </p>
            <button
              type="button"
              onClick={dismiss}
              aria-label="Dismiss"
              className="inline-flex h-9 w-9 flex-none cursor-pointer items-center justify-center rounded-control text-text-3 transition-colors hover:bg-text/[.08] hover:text-text"
            >
              <FiX className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
