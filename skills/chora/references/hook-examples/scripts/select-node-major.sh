# Paste below `set -eu` in an install script when the repository supports only
# one Node major. Hooks inherit the chora CLI's Node (22 or later). This
# selects an existing nvm install of that major and never installs Node.
REQUIRED_NODE_MAJOR=18
case "$(node --version 2>/dev/null || true)" in
  "v$REQUIRED_NODE_MAJOR".*) ;;
  *)
    NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    nvm_status=1
    if [ -s "$NVM_DIR/nvm.sh" ]; then
      # nvm is not written for set -e or set -u: it reads $_, which is unset
      # unless the CLI was started from bash or zsh, and dash's `.` drops
      # --no-use, so loading nvm may first try a .nvmrc or default version.
      set +eu
      . "$NVM_DIR/nvm.sh" --no-use
      nvm use "$REQUIRED_NODE_MAJOR" >/dev/null
      nvm_status=$?
      set -eu
    fi
    if [ "$nvm_status" -ne 0 ]; then
      echo "This repository needs Node $REQUIRED_NODE_MAJOR; install it first, for example: nvm install $REQUIRED_NODE_MAJOR" >&2
      exit 1
    fi
    ;;
esac
node --version
