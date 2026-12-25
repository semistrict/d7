/*
 * sudo for d7mini's Linux: any user becomes any other without a password. The only person there is
 * the one whose browser it runs in. init.c also starts the server through it.
 */
#include <errno.h>
#include <getopt.h>
#include <grp.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static const char USAGE[] =
	"usage: sudo [-EHkKnSv] [-u user] [-g group] [-D directory] [VAR=value] [command [argument ...]]\n"
	"       sudo -i | -s [-u user] [command [argument ...]]\n";

static const struct option LONG_OPTIONS[] = {
	{ "chdir", required_argument, NULL, 'D' },
	{ "group", required_argument, NULL, 'g' },
	{ "help", no_argument, NULL, 'h' },
	{ "list", no_argument, NULL, 'l' },
	{ "login", no_argument, NULL, 'i' },
	{ "non-interactive", no_argument, NULL, 'n' },
	{ "preserve-env", optional_argument, NULL, 'E' },
	{ "prompt", required_argument, NULL, 'p' },
	{ "remove-timestamp", no_argument, NULL, 'K' },
	{ "reset-timestamp", no_argument, NULL, 'k' },
	{ "set-home", no_argument, NULL, 'H' },
	{ "shell", no_argument, NULL, 's' },
	{ "stdin", no_argument, NULL, 'S' },
	{ "user", required_argument, NULL, 'u' },
	{ "validate", no_argument, NULL, 'v' },
	{ "version", no_argument, NULL, 'V' },
	{ NULL, 0, NULL, 0 },
};

static void fail(const char *what) {
	fprintf(stderr, "sudo: %s: %s\n", what, strerror(errno));
	exit(1);
}

/* A name, or a number written as #1000. */
static struct passwd *find_user(const char *name) {
	struct passwd *user = name[0] == '#' ? getpwuid((uid_t)strtoul(name + 1, NULL, 10)) : getpwnam(name);
	if (user) return user;
	fprintf(stderr, "sudo: unknown user %s\n", name);
	exit(1);
}

static gid_t find_group(const char *name) {
	if (name[0] == '#') return (gid_t)strtoul(name + 1, NULL, 10);
	struct group *group = getgrnam(name);
	if (group) return group->gr_gid;
	fprintf(stderr, "sudo: unknown group %s\n", name);
	exit(1);
}

/* `command argument ...` for `sh -c`, with every character that means something to a shell escaped. */
static char *shell_command(char **words) {
	size_t size = 1;
	for (char **word = words; *word; word++) size += 2 * strlen(*word) + 1;
	char *line = malloc(size), *out = line;
	if (!line) fail("malloc");
	for (char **word = words; *word; word++) {
		if (word != words) *out++ = ' ';
		for (const char *in = *word; *in; in++) {
			if (!strchr("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-$", *in)) *out++ = '\\';
			*out++ = *in;
		}
	}
	*out = '\0';
	return line;
}

/* Who asked, as programs run by sudo expect it. Root starting a service did not ask. */
static void describe_caller(char **command) {
	uid_t uid = getuid();
	if (uid == 0) return;
	struct passwd *caller = getpwuid(uid);
	char number[16];
	snprintf(number, sizeof(number), "%u", uid);
	setenv("SUDO_UID", number, 1);
	setenv("SUDO_USER", caller ? caller->pw_name : number, 1);
	snprintf(number, sizeof(number), "%u", getgid());
	setenv("SUDO_GID", number, 1);
	setenv("SUDO_COMMAND", command[0], 1);
}

int main(int argc, char **argv) {
	const char *user_name = "root", *group_name = NULL, *directory = NULL;
	int login = 0, shell = 0, validate = 0;
	int option;

	while ((option = getopt_long(argc, argv, "+D:EHKSVg:hiklnp:su:v", LONG_OPTIONS, NULL)) != -1) {
		switch (option) {
		case 'D': directory = optarg; break;
		case 'g': group_name = optarg; break;
		case 'i': login = 1; break;
		case 's': shell = 1; break;
		case 'u': user_name = optarg; break;
		case 'K': case 'k': case 'l': case 'v': validate = 1; break;
		/* The environment is always kept, and nothing ever asks for a password. */
		case 'E': case 'H': case 'S': case 'n': case 'p': break;
		case 'V': puts("sudo for d7mini"); return 0;
		case 'h': fputs(USAGE, stdout); return 0;
		default: fputs(USAGE, stderr); return 1;
		}
	}
	/* getpwnam() and getpwuid() share one buffer. */
	struct passwd user = *find_user(user_name);
	char *name = strdup(user.pw_name), *home = strdup(user.pw_dir), *user_shell = strdup(user.pw_shell);
	if (!name || !home || !user_shell) fail("strdup");
	gid_t gid = group_name ? find_group(group_name) : user.pw_gid;

	for (; optind < argc && strchr(argv[optind], '=') && argv[optind][0] != '='; optind++) {
		if (putenv(argv[optind]) != 0) fail(argv[optind]);
	}
	char **command = argv + optind;
	if (!*command && !login && !shell) {
		if (validate) return 0;
		fputs(USAGE, stderr);
		return 1;
	}

	/* At most: shell -l -c line NULL */
	char *shell_argv[5] = { NULL };
	if (login || shell) {
		char *own_shell = getenv("SHELL");
		int count = 0;
		shell_argv[count++] = login || !own_shell ? user_shell : own_shell;
		if (login) shell_argv[count++] = "-l";
		if (*command) {
			shell_argv[count++] = "-c";
			shell_argv[count++] = shell_command(command);
		}
		command = shell_argv;
	}

	describe_caller(command);
	setenv("HOME", home, 1);
	setenv("USER", name, 1);
	setenv("LOGNAME", name, 1);
	if (login) setenv("SHELL", user_shell, 1);

	if (initgroups(name, gid) != 0) fail("initgroups");
	if (setresgid(gid, gid, gid) != 0) fail("setresgid");
	if (setresuid(user.pw_uid, user.pw_uid, user.pw_uid) != 0) fail("setresuid");
	if (login && !directory) directory = home;
	if (directory && chdir(directory) != 0) fail(directory);

	execvp(command[0], command);
	int error = errno;
	fprintf(stderr, "sudo: %s: %s\n", command[0], error == ENOENT ? "command not found" : strerror(error));
	return error == ENOENT ? 127 : 126;
}
