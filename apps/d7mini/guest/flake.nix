# d7mini's Linux: the kernel with init.c in it, and the disk with its programs. See
# docs/operations/06_d7mini.md for how to build and ship them.
{
  inputs = {
    rekernel.url = "github:semistrict/rekernel";
    nixpkgs.follows = "rekernel/nixpkgs";
  };

  outputs =
    { rekernel, nixpkgs, ... }:
    let
      inherit (nixpkgs) lib;

      guest =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          unkernel = "${rekernel.inputs.unkernel}/kernel";
          patches = "${unkernel}/patches/linux";
          series = lib.filter (name: name != "") (lib.splitString "\n" (lib.readFile "${patches}/series"));
        in
        rekernel.lib.${system}.mkBrowserGuest {
          name = "d7mini-guest";
          init = ./init.c;
          setuidPrograms.sudo = ./sudo.c;

          # What agents and terminals find on PATH.
          programs = p: [
            p.binutils-unwrapped
            p.codex
            p.coreutils
            p.curl
            p.diffutils
            p.findutils
            p.gawk
            p.git
            p.gnuBash
            p.gnugrep
            p.gnumake
            p.gnupatch
            p.gnused
            p.gnutar
            p.gzip
            p.jq
            p.less
            p.ncurses
            p.postgresql_17
            p.procps
            p.python
            p.redis
            p.unzip
            p.util-linuxMinimal
            p.vim
            p.which
            # What the page needs to run commands, JavaScript and WASI programs, and to mount folders.
            p.guestTools
          ];

          # Clang as Linux's build system expects it, which knows no wasm.
          kernelFakeLlvmDir = pkgs.runCommand "fake-llvm" { nativeBuildInputs = [ pkgs.python3 ]; } ''
            cp -r ${unkernel}/tools/fake-llvm $out
            chmod -R u+w $out
            patchShebangs $out
          '';
          # rekernel adds the wasm-unikernel-* patches itself.
          linuxSrc = pkgs.applyPatches {
            name = "linux-wasm";
            src = pkgs.fetchurl {
              url = "https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.4.tar.xz";
              hash = "sha256-WeSkSScQEgwru7QwiiMBN9QOXDrd/aZW70QxU/AsXbY=";
            };
            patches = map (name: "${patches}/${name}") (
              lib.filter (name: !lib.hasPrefix "wasm-unikernel-" name) series
            );
          };
        };
    in
    {
      packages = lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (system: {
        default = guest system;
        inherit (guest system) kernel toolsDisk;
      });
    };
}
