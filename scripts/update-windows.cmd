@echo off
title Second Brain Starter - Windows Update ^& Uninstall Obsidian
powershell.exe -NoProfile -ExecutionPolicy Bypass -NoExit -Command "try { Invoke-RestMethod 'https://second-brain-starter-sigma.vercel.app/update-windows.ps1' | Invoke-Expression } catch { Write-Warning 'Could not fetch remote script; running local Obsidian uninstall...'; winget uninstall --id Obsidian.Obsidian --exact --accept-source-agreements }"
