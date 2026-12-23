Unofficial test build. Not affiliated with Microsoft, T3 Tools or Google.

| System | File |
| --- | --- |
| **Windows 10/11 (x64)** | `YCodeSetup-x64.exe`, or `YCode-win32-x64.zip` to run without installing |
| **Linux (x64)** | `YCode-linux-x64.tar.gz`: extract it and run `./ycode` |
| **macOS (Apple silicon)** | `YCode-darwin-arm64.zip` |

The files are not signed with a paid certificate, so the system warns you the first time:
- **Windows**: *More info*, then *Run anyway*.
- **Ubuntu 23.10 or later**: if YCode does not start, run `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox` in its folder.
- **macOS**: move YCode to Applications, then run `xattr -dr com.apple.quarantine /Applications/YCode.app` in Terminal.

On first use, the agent panel offers to download the agent engine (about 550 MB). **Agents run commands and edit files without asking by default**; you can change this under the text box.
