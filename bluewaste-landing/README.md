# BlueWaste product and download page

The [BlueWaste product landing page](https://bluewaste-system-landingpage.vercel.app/) and the [BlueWaste web portal](https://bluewaste-system-project.vercel.app/) use separate Vercel projects. The landing page provides the product showcase, Android APK, PDF manual, and links to the web portal.

## Local preview

From the repository root, copy the Group01 deliverables into the landing page's downloads directory.

```powershell
New-Item -Force -ItemType Directory bluewaste-landing/downloads | Out-Null
Copy-Item submission/02-android/Group01_BlueWaste.apk bluewaste-landing/downloads/BlueWaste.apk
Copy-Item submission/01-documents/Manual_Revision/Group01_BlueWaste_UserManual_Final_CitizenFlow.pdf bluewaste-landing/downloads/BlueWaste_UserManual.pdf
python -m http.server 8097 --bind 127.0.0.1 --directory bluewaste-landing
```

Open [the landing page preview](http://127.0.0.1:8097/). The release APK is about 135 MB and the download button saves it as `BlueWaste.apk`.

## Deployment

After copying the two deliverables, run `node bluewaste-landing/package-static.mjs <empty-output-directory>`. This builds a static site with a gzip transfer of the APK. The download button decompresses it in a current browser and saves the original signed `BlueWaste.apk`.

Publish the static output through the Vercel project bound to `bluewaste-system-landingpage.vercel.app`. For a prebuilt Vercel deployment, place the static output under `.vercel/output/static` in a staging directory and add `.vercel/output/config.json` containing `{"version":3}`. Link the staging directory to the landing project before running `vercel deploy --prebuilt`.

After publishing, open the public page in a signed-out browser, follow the web portal and manual links, and compare the downloaded APK's SHA-256 with `submission/02-android/APK_Details.md`.
