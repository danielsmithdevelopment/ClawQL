"use client";

import { useEffect, useMemo, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { TabBar } from "@/components/managed/TabBar";
import { fetchManagedSkills } from "@/lib/managed/client";
import type {
  ManagedActiveSkill,
  ManagedProposedSkill,
  ManagedRetiredSkill,
  ManagedSkillItem,
} from "@/lib/managed/live/skills";
import type { SkillStage } from "@/lib/managed/fixtures-ops";
import { cn } from "@/lib/utils";

const CRUMB: Record<SkillStage, string> = {
  active: "Active",
  proving: "Being proven",
  proposed: "Proposed",
  retired: "Retired",
};

export function SkillsPage() {
  const [stage, setStage] = useState<SkillStage>("active");
  const [active, setActive] = useState<ManagedActiveSkill[]>([]);
  const [proposed, setProposed] = useState<ManagedProposedSkill[]>([]);
  const [proving, setProving] = useState<ManagedSkillItem[]>([]);
  const [retired, setRetired] = useState<ManagedRetiredSkill[]>([]);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedSkills()
      .then((res) => {
        if (cancelled) return;
        setActive([...(res.active ?? [])]);
        setProposed([...(res.proposed ?? [])]);
        setProving([...(res.proving ?? [])]);
        setRetired([...(res.retired ?? [])]);
        setSource(res.source ?? "live");
        setSelectedId(res.proving?.[0]?.id ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setActive([]);
        setProposed([]);
        setProving([]);
        setRetired([]);
        setSource("live");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selected = useMemo(
    () => proving.find((s) => s.id === selectedId) ?? proving[0] ?? null,
    [proving, selectedId]
  );

  const counts = {
    active: active.length,
    proving: proving.length,
    proposed: proposed.length,
    retired: retired.length,
  };

  const empty =
    counts.active + counts.proving + counts.proposed + counts.retired === 0 && source !== "loading";

  return (
    <PageChrome
      crumbs={["Skills", CRUMB[stage]]}
      title="Skills"
      description="Reusable procedures your agents have learned or your team has written. Every skill proves itself before it's trusted, and stays sandboxed after."
      actions={
        <DisabledAction
          reason="Manual skill authoring UI is deferred — propose skills via agents or the skills registry API"
          data-testid="skills-add"
        >
          Add a skill
        </DisabledAction>
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="skills-data-source">
        Skills source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org skill store" : "Demo fixture"}
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-600">
        <span className="font-medium text-slate-800">How a skill earns trust:</span>
        {(
          [
            ["Proposed", "bg-slate-100 text-slate-700"],
            ["Being proven", "bg-amber-100 text-amber-900"],
            ["Review", "bg-sky-100 text-sky-900"],
            ["Active", "bg-emerald-100 text-emerald-800"],
          ] as const
        ).map(([label, cls], i) => (
          <span key={label} className="inline-flex items-center gap-1">
            {i > 0 ? <span className="text-slate-300">→</span> : null}
            <span className={cn("rounded-md px-2 py-0.5 text-xs font-medium", cls)}>{label}</span>
          </span>
        ))}
      </div>

      <TabBar
        testIdPrefix="skills-tab"
        value={stage}
        onChange={(id) => {
          setStage(id);
          if (id === "proving" && proving[0]) setSelectedId(proving[0].id);
        }}
        tabs={[
          { id: "active", label: "Active", count: counts.active },
          { id: "proving", label: "Being proven", count: counts.proving },
          { id: "proposed", label: "Proposed", count: counts.proposed },
          { id: "retired", label: "Retired", count: counts.retired },
        ]}
      />

      {empty ? (
        <p
          className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
          data-testid="skills-empty"
        >
          No skills yet. Proposed and learned skills will appear here for this org.
        </p>
      ) : null}

      {!empty && stage === "active" ? (
        <SkillTable
          testId="skills-active"
          rows={active.map((r) => ({
            id: r.id,
            name: r.name,
            description: r.description,
            meta: r.keyGroup,
            extra: `${r.runs7d} runs · ${r.touchesLabel}`,
          }))}
        />
      ) : null}
      {!empty && stage === "proposed" ? (
        <SkillTable
          testId="skills-proposed"
          rows={proposed.map((r) => ({
            id: r.id,
            name: r.name,
            description: r.description,
            meta: r.attribution,
            extra: r.blocker ?? (r.canProve ? "Ready to prove" : ""),
          }))}
        />
      ) : null}
      {!empty && stage === "retired" ? (
        <SkillTable
          testId="skills-retired"
          rows={retired.map((r) => ({
            id: r.id,
            name: r.name,
            description: r.reasonLabel,
            meta: r.keyGroup,
            extra: r.when,
          }))}
        />
      ) : null}
      {!empty && stage === "proving" ? (
        <div
          className="grid gap-4 lg:grid-cols-[minmax(14rem,20rem)_1fr]"
          data-testid="skills-proving"
        >
          <ul className="space-y-2">
            {proving.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(s.id)}
                  className={cn(
                    "w-full rounded-xl border px-3 py-3 text-left",
                    selected?.id === s.id
                      ? "border-amber-200 bg-amber-50/70"
                      : "border-slate-200 bg-white hover:border-slate-300"
                  )}
                >
                  <p className="font-mono text-sm font-semibold text-slate-900">{s.name}</p>
                  <p className="text-xs text-slate-500">{s.badge}</p>
                </button>
              </li>
            ))}
          </ul>
          {selected ? (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <h2 className="font-mono text-lg font-semibold text-slate-900">{selected.name}</h2>
              <p className="mt-1 text-sm text-slate-600">{selected.badge}</p>
              <p className="mt-4 text-sm text-slate-500">
                Evidence and promotion actions appear here once skill evaluation is connected for
                this org.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </PageChrome>
  );
}

function SkillTable({
  testId,
  rows,
}: {
  testId: string;
  rows: readonly { id: string; name: string; description: string; meta: string; extra: string }[];
}) {
  if (rows.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500">
        Nothing in this stage yet.
      </p>
    );
  }
  return (
    <div
      className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm"
      data-testid={testId}
    >
      <table className="w-full min-w-[40rem] text-left text-sm">
        <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-4 py-3 font-medium">Skill</th>
            <th className="px-4 py-3 font-medium">Meta</th>
            <th className="px-4 py-3 font-medium">Detail</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((row) => (
            <tr key={row.id}>
              <td className="px-4 py-3">
                <p className="font-mono text-sm font-semibold text-slate-900">{row.name}</p>
                <p className="text-xs text-slate-500">{row.description}</p>
              </td>
              <td className="px-4 py-3 text-slate-600">{row.meta}</td>
              <td className="px-4 py-3 text-slate-600">{row.extra}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
