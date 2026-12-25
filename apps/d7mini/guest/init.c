// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * PID 1 of d7mini's Linux, linked into its kernel. It mounts the disks, sets up the network and the
 * user `agent`, puts the tools disk's programs on PATH, and keeps two programs running: kwexecd, as
 * root, which runs what the page asks for, and the Dockyard 7 server, as `agent`.
 *
 * Based on unkernel's guest/src/rk_browser_init.c.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <limits.h>
#include <net/if.h>
#include <net/route.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define AGENT_ID 1000
#define HOME "/home/agent"
#define SERVER_DATA HOME "/t3-home"
#define TOOLS "/opt/w64"
#define CA_CERTIFICATES "/etc/ssl/certs/ca-certificates.crt"

/* Disks from before there was an `agent` had their paths, and so their first project, in /data. */
#define FORMER_HOME "/data"
#define FORMER_HOME_MARK HOME "/.d7mini-data-paths"

/* A program that is started again when it ends. */
struct service {
	const char *path;
	char *const *argv;
	pid_t pid;
	time_t started;
};

static void complain(const char *what) {
	fprintf(stderr, "[init] %s: %s\n", what, strerror(errno));
}

static void start_service(struct service *service) {
	/* At once the first time, and after a run of some length. */
	if (service->started && time(NULL) - service->started < 2) sleep(1);
	service->started = time(NULL);
	errno = posix_spawn(&service->pid, service->path, NULL, NULL, service->argv, environ);
	if (errno) {
		complain(service->path);
		service->pid = -1;
	}
}

/* Keeps the services running and reaps the orphans. */
static _Noreturn void supervise(struct service *services, int count) {
	for (int i = 0; i < count; i++) start_service(&services[i]);
	for (;;) {
		int status;
		pid_t pid = wait(&status);
		if (pid < 0 && errno != EINTR) sleep(1); /* nothing could be started */
		for (struct service *service = services; service < services + count; service++) {
			if (pid < 0 ? service->pid >= 0 : service->pid != pid) continue;
			if (pid > 0) {
				int signaled = WIFSIGNALED(status);
				fprintf(stderr, "[init] %s ended (%s %d), restarting...\n", service->path,
				        signaled ? "signal" : "status", signaled ? WTERMSIG(status) : WEXITSTATUS(status));
			}
			start_service(service);
		}
	}
}

static void write_file(const char *path, const char *content) {
	int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
	if (fd < 0 || write(fd, content, strlen(content)) < 0) complain(path);
	if (fd >= 0) close(fd);
}

static void make_directories(const char *const *paths) {
	for (; *paths; paths++) {
		if (mkdir(*paths, 0755) != 0 && errno != EEXIST) complain(*paths);
	}
}

static void set_address(int fd, unsigned long request, struct ifreq *interface, const char *address) {
	struct sockaddr_in *in = (struct sockaddr_in *)&interface->ifr_addr;
	in->sin_family = AF_INET;
	inet_pton(AF_INET, address, &in->sin_addr);
	if (ioctl(fd, request, interface) != 0) complain(interface->ifr_name);
}

static void bring_up(int fd, const char *name, const char *address, const char *netmask) {
	struct ifreq interface = { 0 };
	strcpy(interface.ifr_name, name);
	set_address(fd, SIOCSIFADDR, &interface, address);
	set_address(fd, SIOCSIFNETMASK, &interface, netmask);
	if (ioctl(fd, SIOCGIFFLAGS, &interface) != 0) return complain(name);
	interface.ifr_flags |= IFF_UP | IFF_RUNNING;
	if (ioctl(fd, SIOCSIFFLAGS, &interface) != 0) complain(name);
}

/* The addresses are those of unkernel's network in the page (NetStack). */
static void set_up_network(void) {
	int fd = socket(AF_INET, SOCK_DGRAM, 0);
	if (fd < 0) return complain("network");
	bring_up(fd, "lo", "127.0.0.1", "255.0.0.0");
	bring_up(fd, "eth0", "10.0.2.15", "255.255.255.0");
	struct rtentry route = { .rt_flags = RTF_UP | RTF_GATEWAY, .rt_dev = "eth0" };
	struct sockaddr_in *gateway = (struct sockaddr_in *)&route.rt_gateway;
	route.rt_dst.sa_family = route.rt_genmask.sa_family = gateway->sin_family = AF_INET;
	inet_pton(AF_INET, "10.0.2.2", &gateway->sin_addr);
	if (ioctl(fd, SIOCADDRT, &route) != 0) complain("default route");
	close(fd);
	write_file("/etc/resolv.conf", "nameserver 10.0.2.3\nnameserver 1.1.1.1\n");
	write_file("/etc/hosts", "127.0.0.1 localhost d7mini\n::1 localhost\n");
	write_file("/etc/hostname", "d7mini\n");
	if (sethostname("d7mini", strlen("d7mini")) != 0) complain("hostname");
}

static void set_up_users(void) {
	write_file("/etc/passwd",
	           "root:x:0:0:root:/root:/bin/bash\n"
	           "agent:x:1000:1000:agent:" HOME ":/bin/bash\n"
	           "nobody:x:65534:65534:nobody:/:/bin/false\n");
	write_file("/etc/group",
	           "root:x:0:\n"
	           "tty:x:5:\n"
	           "sudo:x:27:agent\n"
	           "agent:x:1000:\n"
	           "nogroup:x:65534:\n");
}

static int give_to_agent(const char *path, const struct stat *status, int type, struct FTW *position) {
	(void)status, (void)type, (void)position;
	if (lchown(path, AGENT_ID, AGENT_ID) != 0) complain(path);
	return 0;
}

/* Everything on an older disk belongs to root. The server's data comes last, and tells if all is done. */
static void adopt_former_home(void) {
	struct stat server_data;
	if (stat(SERVER_DATA, &server_data) != 0 || server_data.st_uid == AGENT_ID) return;
	fprintf(stderr, "[init] giving " HOME " to agent...\n");
	write_file(FORMER_HOME_MARK, "The first project of this disk is " FORMER_HOME "/workspace.\n");
	DIR *home = opendir(HOME);
	if (!home) return complain(HOME);
	for (struct dirent *entry; (entry = readdir(home));) {
		char path[PATH_MAX];
		snprintf(path, sizeof(path), HOME "/%s", entry->d_name);
		if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..") || !strcmp(path, SERVER_DATA)) continue;
		nftw(path, give_to_agent, 16, FTW_PHYS | FTW_MOUNT);
	}
	closedir(home);
	nftw(SERVER_DATA, give_to_agent, 16, FTW_PHYS | FTW_MOUNT | FTW_DEPTH);
}

static void make_agent_directory(const char *path) {
	if (mkdir(path, 0755) != 0) {
		if (errno != EEXIST) complain(path);
		return;
	}
	if (chown(path, AGENT_ID, AGENT_ID) != 0) complain(path);
}

/* Closing or reloading the page is a power cut, so files must not wait in memory for the usual 30 seconds. */
static void write_files_soon(void) {
	write_file("/proc/sys/vm/dirty_expire_centisecs", "100\n");
	write_file("/proc/sys/vm/dirty_writeback_centisecs", "100\n");
}

static void set_up_home(void) {
	write_files_soon();
	/* With nodelalloc, a commit takes the content of new files along, not just their names. */
	if (mount("/dev/wda", HOME, "ext4", 0, "commit=1,nodelalloc") != 0) {
		complain("/dev/wda, so files will not be kept");
		if (mount("tmpfs", HOME, "tmpfs", 0, "mode=755") != 0) complain(HOME);
	}
	adopt_former_home();
	if (chown(HOME, AGENT_ID, AGENT_ID) != 0) complain(HOME);
	if (symlink(HOME, FORMER_HOME) != 0) complain(FORMER_HOME);
	make_agent_directory(HOME "/workspace");
	make_agent_directory(SERVER_DATA);
}

/* Makes `path` a link to `target`, if that is there. */
static void link_as(const char *target, const char *path) {
	if (access(target, F_OK) != 0) return;
	(void)unlink(path);
	if (symlink(target, path) != 0) complain(path);
}

/* Links everything in the directory `from` into the directory `to`. */
static void link_entries(const char *from, const char *to) {
	DIR *directory = opendir(from);
	if (!directory) return complain(from);
	for (struct dirent *entry; (entry = readdir(directory));) {
		char target[PATH_MAX], path[PATH_MAX];
		if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
		snprintf(target, sizeof(target), "%s/%s", from, entry->d_name);
		snprintf(path, sizeof(path), "%s/%s", to, entry->d_name);
		link_as(target, path);
	}
	closedir(directory);
}

/* What the tools disk has is where programs look for it. */
static void set_up_tools(void) {
	if (mount("/dev/wdc", TOOLS, "ext4", MS_RDONLY, NULL) != 0) complain("/dev/wdc, the tools");
	link_entries(TOOLS "/bin", "/usr/bin");
	link_entries(TOOLS "/bin", "/bin");
	link_entries(TOOLS "/lib", "/usr/lib");
	link_entries(TOOLS "/libexec", "/usr/libexec");
	link_entries(TOOLS "/share", "/usr/share");
	link_as(TOOLS "/bin/python3", "/usr/bin/python");
	link_as(TOOLS CA_CERTIFICATES, CA_CERTIFICATES);
}

static void mount_kernel_file_systems(void) {
	if (mount("proc", "/proc", "proc", 0, NULL) != 0) complain("/proc");
	if (mount("sysfs", "/sys", "sysfs", 0, NULL) != 0) complain("/sys");
	if (mount("tmpfs", "/tmp", "tmpfs", 0, "mode=1777") != 0) complain("/tmp");
	if (mount("devpts", "/dev/pts", "devpts", 0, "gid=5,mode=0620,ptmxmode=0666") != 0) complain("/dev/pts");
	if (access("/dev/ptmx", F_OK) != 0) (void)symlink("/dev/pts/ptmx", "/dev/ptmx");
	/* What a program has open, by name: bash's <(...) and /dev/stdin. */
	(void)symlink("/proc/self/fd", "/dev/fd");
	(void)symlink("/proc/self/fd/0", "/dev/stdin");
	(void)symlink("/proc/self/fd/1", "/dev/stdout");
	(void)symlink("/proc/self/fd/2", "/dev/stderr");
}

int main(void) {
	static const char *const directories[] = {
		"/bin", "/dev", "/dev/pts", "/etc", "/etc/ssl", "/etc/ssl/certs", "/etc/t3code", "/home", HOME, "/opt",
		TOOLS, "/proc", "/root", "/run", "/sys", "/t3", "/tmp", "/usr", "/usr/bin", "/usr/lib", "/usr/libexec",
		"/usr/local", "/usr/local/bin", "/usr/share", "/var", NULL,
	};
	make_directories(directories);
	mount_kernel_file_systems();
	set_up_network();
	set_up_users();
	set_up_home();
	if (mount("/dev/wdb", "/t3", "ext4", MS_RDONLY, NULL) != 0) complain("/dev/wdb, the server");
	set_up_tools();
	(void)symlink("/tmp", "/var/tmp");
	write_file("/etc/t3code/policy.json",
	           "{\"schemaVersion\":1,\"organization\":\"d7mini\",\"limits\":{\"telemetry\":false}}\n");

	setenv("HOME", "/root", 1);
	setenv("USER", "root", 1);
	setenv("LOGNAME", "root", 1);
	setenv("PATH", "/usr/local/bin:/usr/bin:/bin", 1);
	setenv("SHELL", "/bin/bash", 1);
	setenv("TERM", "xterm-256color", 1);
	setenv("PYTHONHOME", "/usr", 1);
	setenv("SSL_CERT_FILE", CA_CERTIFICATES, 1);
	setenv("REKERNEL_FETCH_PROXY", "http://10.0.3.1:8080", 1);
	setenv("KWJS_WAIT_FOR_HOST", "1", 1); /* The page may not serve JavaScript programs yet. */

	char *workspace = access(FORMER_HOME_MARK, F_OK) == 0 ? FORMER_HOME "/workspace" : HOME "/workspace";
	if (chdir(workspace) != 0) complain(workspace);
	fprintf(stderr, "[init] ready, starting the Dockyard 7 server...\n");
	struct service services[] = {
		{ .path = "/usr/bin/kwexecd", .argv = (char *const[]){ "kwexecd", NULL } },
		{ .path = "/usr/bin/sudo", .argv = (char *const[]){
			"sudo", "-u", "agent", "--", "node", "/t3/dist/bin.mjs", "--port", "3773", "--host", "0.0.0.0",
			"--base-dir", SERVER_DATA, "--auto-bootstrap-project-from-cwd", "--no-browser", workspace, NULL } },
	};
	supervise(services, sizeof(services) / sizeof(services[0]));
}
