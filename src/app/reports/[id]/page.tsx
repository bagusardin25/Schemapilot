import type { Metadata } from "next";
import { CheckReportView, RerunLink } from "@/components/check/CheckReportView";
import { ReportFrame, SavedReport } from "@/components/check/SavedReport";
import { headlineOf } from "@/lib/checks";
import { recordedReport } from "@/lib/samples/recorded";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const report = recordedReport((await params).id);
  if (!report) return { title: "Report", robots: { index: false } };
  const head = headlineOf(report);
  return { title: `${report.title}: ${head.title}`, description: head.text };
}

/** The recorded examples are rendered here; every other id is looked up in the visitor's browser. */
export default async function ReportPage({ params }: Props) {
  const { id } = await params;
  const report = recordedReport(id);
  if (!report) return <SavedReport id={id} />;
  return (
    <ReportFrame>
      <CheckReportView report={report} actions={<RerunLink report={report} />} />
    </ReportFrame>
  );
}
