# PocketPC Android companion — development build

The Android app is a native connection manager for PocketPC's existing browser workspace and independent cloud library. It saves only explicit HTTPS origins on the device. It does not embed a WebView, store workspace keys or cloud passphrases, expose local file permissions, install a VPN, bypass certificate trust, or provide a new native file manager.

Use **My PC > Connection** in the PC workspace to obtain the trusted HTTPS address, then enter it in the companion. Optionally add your independently running private cloud endpoint. **Check PC connection** calls the credential-free reachability endpoint using Android's normal HTTPS certificate and hostname checks. **Open workspace** and **Open cloud library** open the existing site in a compatible system browser. Passkeys, encrypted local browser files, file uploads, and cloud synchronization are handled by that browser. If Android's native network trust rejects a private certificate, fix the certificate trust or use the browser diagnostics rather than suppressing verification. Access from outside the home still requires an authorized private network route or an appropriately deployed private host.

## Build and test

Requires JDK 17, Gradle 8.9, Android SDK platform 35, and Android build tools 35.0.0. The build uses Android Gradle Plugin 8.7.3, min SDK 26 and target SDK 35.

From the repository:

```text
gradle -p android :app:lintDebug :app:assembleDebug
```

Run the standalone Java endpoint-policy test using JDK 17:

```text
javac -d build/host-tests android/app/src/main/java/com/pocketpc/companion/EndpointPolicy.java android/host-tests/EndpointPolicyTest.java
java -cp build/host-tests EndpointPolicyTest
```

The GitHub verification workflow builds and checks the debug APK and uploads it as an Actions artifact. Debug builds are development-signed, not production-signed or published to an app store. Installation and runtime behavior on authorized physical Android devices still require testing. iOS native packaging and a full native file browser remain separate development work.


The PC connection screen can copy a credential-free HTTPS /connect link. Choose **Paste PC setup link** in the companion to import its origin and explicitly check or save it. The native cloud check uses the new /v1/reachability JSON response, which requires an updated cloud service. It does not retrieve snapshot metadata or credentials.
