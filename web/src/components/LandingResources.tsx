import Image from "next/image";
import Link from "next/link";
import { Button } from "@/components/ui/button";

const repositoryUrl = "https://github.com/ivan3-5/bluewaste-system";

function httpsUrl(value: string | undefined) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export const androidDownloadUrl = httpsUrl(process.env.NEXT_PUBLIC_ANDROID_APK_URL);
const manualUrl = httpsUrl(process.env.NEXT_PUBLIC_USER_MANUAL_URL);
const demoUrl = httpsUrl(process.env.NEXT_PUBLIC_DEMO_VIDEO_URL);
const supportUrl = httpsUrl(process.env.NEXT_PUBLIC_SUPPORT_URL);

const previews = [
  { file: "citizen-report.webp", width: 315, height: 635, name: "Citizen", description: "Submit a waste report with photos and review its analysis." },
  { file: "worker-route.webp", width: 308, height: 630, name: "Field worker", description: "Open the route to an assigned waste report." },
];

export function LandingResources() {
  return (
    <>
      <section id="screenshots" className="scroll-mt-20 bg-slate-50 px-4 py-16 sm:px-6">
        <div className="mx-auto max-w-6xl">
          <h2 className="text-3xl font-extrabold tracking-tight text-slate-900">BlueWaste screens</h2>
          <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1.7fr]">
            {previews.map(({ file, width, height, name, description }) => (
              <figure key={file} className="rounded-2xl border border-slate-200 bg-white p-5">
                <Image src={`/previews/${file}`} alt={description} width={width} height={height} className="mx-auto h-auto max-h-96 w-auto rounded-lg object-contain" />
                <figcaption className="mt-5 text-sm text-slate-600"><strong className="block text-slate-900">{name}</strong>{description}</figcaption>
              </figure>
            ))}
            <figure className="rounded-2xl border border-slate-200 bg-white p-5 sm:col-span-2 lg:col-span-1">
              <Image src="/previews/lgu-dashboard.webp" alt="LGU dashboard showing report metrics and analytics" width={1035} height={518} className="h-auto w-full rounded-lg border border-slate-100" />
              <figcaption className="mt-5 text-sm text-slate-600"><strong className="block text-slate-900">LGU administrator</strong>Monitor report counts, status, and waste trends in the web dashboard.</figcaption>
            </figure>
          </div>
        </div>
      </section>

      <section id="download" className="scroll-mt-20 bg-white px-4 py-16 sm:px-6">
        <div className="mx-auto grid max-w-6xl gap-10 md:grid-cols-2">
          <div>
            <h2 className="text-3xl font-extrabold tracking-tight text-slate-900">Install BlueWaste for Android</h2>
            <p className="mt-4 text-slate-600">Version 1.0.0 requires Android 7.0 or later, a camera or photo library, and internet access for sign-in, maps, and synchronizing reports. The APK is about 135 MB. Allow extra space for installation and saved photos.</p>
            <ol className="mt-5 list-decimal space-y-2 pl-5 text-slate-600">
              <li>Download the BlueWaste APK from the project distribution link or use the evaluator’s LMS attachment.</li>
              <li>Open the APK from Downloads. If Android prompts you, allow installation from the app that opened the trusted file.</li>
              <li>Tap Install, open BlueWaste, and sign in with your Citizen or Field Worker account. Enable camera and location access when needed.</li>
              <li>Use the web portal to sign in as an LGU administrator.</li>
            </ol>
            <div className="mt-6 flex flex-wrap gap-3">
              {androidDownloadUrl && <Button asChild><a href={androidDownloadUrl}>Download APK</a></Button>}
              <Button asChild variant="outline"><Link href="/login">Open web portal</Link></Button>
            </div>
          </div>
          <div className="rounded-2xl border border-blue-100 bg-blue-50/60 p-6 sm:p-8">
            <h3 className="text-xl font-bold text-slate-900">Documentation and support</h3>
            <p className="mt-3 text-sm leading-relaxed text-slate-600">If installation is blocked, check that Android allows the source you used to open the APK. If sign-in fails, reconnect to the internet, confirm your email verification, or use Forgot Password.</p>
            <ul className="mt-5 space-y-3 text-sm font-semibold text-blue-800">
              {manualUrl && <li><a className="hover:underline" href={manualUrl}>System user manual (PDF)</a></li>}
              {demoUrl && <li><a className="hover:underline" href={demoUrl}>Watch the system demo</a></li>}
              <li><a className="hover:underline" href={`${repositoryUrl}#readme`}>Source code and setup guide</a></li>
              <li><a className="hover:underline" href={supportUrl ?? `${repositoryUrl}/issues`}>Project support</a></li>
            </ul>
            <h3 className="mt-8 text-xl font-bold text-slate-900">Development team</h3>
            <p className="mt-3 text-sm text-slate-600">Ivan T. Adcan, Joey L. Allonar, and Charls L. Rebaja</p>
            <p className="mt-2 text-sm text-slate-600">Institute of Computing, Davao del Norte State College</p>
          </div>
        </div>
      </section>
    </>
  );
}
