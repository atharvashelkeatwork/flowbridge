@rem Gradle wrapper for Windows. Requires the pinned JDK 21 on PATH.
@if "%DEBUG%"=="" @echo off
setlocal
set DIRNAME=%~dp0
java -classpath "%DIRNAME%gradle\wrapper\gradle-wrapper.jar" org.gradle.wrapper.GradleWrapperMain %*
exit /b %ERRORLEVEL%
