#!/usr/bin/env bash
# Resuelve JAVA_HOME para Firebase Tools Emulators priorizando JDK 25+ (requisito firebase-tools@16+)
# con fallback automático a JDK 21 sin alterar la configuración global de Android/Gradle.

for _mr_jdk_home in \
    "${HOME}/Library/Java/JavaVirtualMachines/temurin-25.jdk/Contents/Home" \
    "/Library/Java/JavaVirtualMachines/temurin-25.jdk/Contents/Home" \
    "/usr/local/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home" \
    "/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home" \
    "/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home"; do
    if [ -x "${_mr_jdk_home}/bin/java" ]; then
        export JAVA_HOME="${_mr_jdk_home}"
        export PATH="${JAVA_HOME}/bin:${PATH}"
        break
    fi
done
unset _mr_jdk_home
