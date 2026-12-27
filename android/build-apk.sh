#!/bin/bash
# Builds a signed APK without Gradle or Android Studio.
# Needs: a JDK, aapt2, zipalign, apksigner, and dx (dalvik-exchange) or d8, plus an API 34 android.jar.
#   On Ubuntu: apt install aapt zipalign apksigner dalvik-exchange
#   Usage: ANDROID_JAR=/path/to/platforms/android-34/android.jar ./build-apk.sh
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_JAR:?Set ANDROID_JAR to the android.jar of API 34}"
SRC=app/src/main; OUT=build; rm -rf $OUT; mkdir -p $OUT/{gen,classes,dex}
VC=$(sed -n 's/.*versionCode \([0-9]*\).*/\1/p' app/build.gradle); VN=$(sed -n "s/.*versionName '\(.*\)'.*/\1/p" app/build.gradle)

if [ ! -f signing/family-monitor.jks ]; then
  mkdir -p signing; (umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=' > signing/password.txt)
  keytool -genkeypair -keystore signing/family-monitor.jks -alias family-monitor -keyalg RSA -keysize 3072 \
    -validity 10950 -dname "CN=Family Monitor" -storepass:file signing/password.txt -keypass:file signing/password.txt
fi

aapt2 compile --dir $SRC/res -o $OUT/res.zip
sed 's/<manifest /<manifest package="app.familymonitor.child" /' $SRC/AndroidManifest.xml > $OUT/AndroidManifest.xml
aapt2 link -o $OUT/base.apk -I "$ANDROID_JAR" --manifest $OUT/AndroidManifest.xml --java $OUT/gen \
  --min-sdk-version 34 --target-sdk-version 34 --version-code "$VC" --version-name "$VN" --auto-add-overlay $OUT/res.zip
javac -nowarn -Xlint:-options -encoding UTF-8 -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d $OUT/classes \
  $(find $SRC/java $OUT/gen -name '*.java')
if command -v d8 >/dev/null; then d8 --release --min-api 34 --lib "$ANDROID_JAR" --output $OUT/dex $(find $OUT/classes -name '*.class')
else dalvik-exchange --dex --min-sdk-version=26 --output=$OUT/dex/classes.dex $OUT/classes; fi
(cd $OUT/dex && zip -q ../base.apk classes.dex)
zipalign -p -f 4 $OUT/base.apk $OUT/aligned.apk
apksigner sign --ks signing/family-monitor.jks --ks-pass file:signing/password.txt --out $OUT/FamilyMonitor.apk $OUT/aligned.apk
apksigner verify --verbose $OUT/FamilyMonitor.apk | head -5
ls -l $OUT/FamilyMonitor.apk
