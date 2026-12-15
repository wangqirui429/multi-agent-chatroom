Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptsDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(scriptsDir)
shell.CurrentDirectory = projectRoot
cmd = "node """ & fso.BuildPath(scriptsDir, "launcher.mjs") & """"
shell.Run cmd, 0, False
