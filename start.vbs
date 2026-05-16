Set shell = CreateObject("WScript.Shell")
projectDir = shell.ExpandEnvironmentStrings("%USERPROFILE%") & "\Projects\thinking-reader"
shell.Run "cmd /c cd /d """ & projectDir & """ && node server.js", 0, False
